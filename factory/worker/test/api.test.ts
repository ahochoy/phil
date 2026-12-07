import { SELF, applyD1Migrations, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { clearAccessKeyCache } from "../src/access";
import {
  ICON_NAMES,
  type Item,
  type Run,
  type RunEvent,
  appendEvent,
  appendRunEvent,
  createProject,
  createRun,
  getProject,
  getRun,
  recordModelCall,
  setItem,
  updateRun,
  upsertItem,
  type Project,
} from "../src/db/repo";
import { ACCEPTED, refused, type RunReply } from "../src/run/contract";
import { d1Sql } from "../src/db/sql";
import { enqueueTicketUpdates, markFailed, markRetry } from "../src/db/ticket-updates";
import type { ProjectAgent } from "../src/project-agent";
import { CERTS_URL, type AccessKey, accessJwt, accessKey, jwksRoute, mockFetch } from "./support/access";
import { FakeTicketAdapter, LINEAR_STATUSES, linearTicket } from "./support/fake-ticket-adapter";

const db = d1Sql(env.DB);
let key: AccessKey;

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
  key = await accessKey();
});

beforeEach(() => {
  clearAccessKeyCache();
  mockFetch({ [CERTS_URL]: jwksRoute(key) });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ORIGIN = "https://factory.test";

// Same-origin by default, as the web app's requests are; a test can override or drop Origin (null).
async function api(path: string, init: RequestInit & { json?: unknown; origin?: string | null } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Cf-Access-Jwt-Assertion", await accessJwt(key));
  const { origin, ...withoutOrigin } = init;
  init = withoutOrigin;
  if (origin !== null) headers.set("Origin", origin ?? ORIGIN);
  const { json, ...rest } = init;
  if (json !== undefined) headers.set("Content-Type", "application/json");
  return SELF.fetch(`https://factory.test${path}`, { ...rest, headers, body: json !== undefined ? JSON.stringify(json) : rest.body });
}

const uniqueRepo = () => `acme/shop-${crypto.randomUUID().slice(0, 8)}`;
const LINEAR_TEAM = () => crypto.randomUUID();

function newProject(overrides: Record<string, unknown> = {}) {
  return { name: "Shop", sourceKind: "github", sourceRef: uniqueRepo(), repo: "acme/shop", ...overrides };
}

async function seedProject(overrides: Partial<Omit<Project, "id">> = {}): Promise<Project> {
  return createProject(db, {
    name: "Seeded",
    sourceKind: "github",
    sourceRef: uniqueRepo(),
    repo: "acme/shop",
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: {},
    ...overrides,
  });
}

const MISSING = "00000000-0000-4000-8000-000000000000";

describe("projects", () => {
  test("POST creates a project with defaults, and GET lists it", async () => {
    const res = await api("/api/projects", { method: "POST", json: newProject({ specMd: "A tea shop." }) });
    expect(res.status).toBe(201);
    const { project } = (await res.json()) as { project: Project };
    expect(project).toMatchObject({ name: "Shop", sourceKind: "github", status: "active", specMd: "A tea shop.", contextMd: "", policyMd: "", settings: {} });
    expect(await getProject(db, project.id)).toEqual(project);

    const list = (await (await api("/api/projects")).json()) as { projects: Project[] };
    expect(list.projects.map((p) => p.id)).toContain(project.id);
  });

  test("POST accepts a Linear project inside a team", async () => {
    const team = LINEAR_TEAM();
    const linearProject = crypto.randomUUID();
    const res = await api("/api/projects", {
      method: "POST",
      json: newProject({ sourceKind: "linear", sourceRef: linearProject, sourceParentRef: team, settings: { models: { triage: "anthropic/claude-haiku-5.5" } } }),
    });
    expect(res.status).toBe(201);
    const { project } = (await res.json()) as { project: Project };
    expect(project).toMatchObject({ sourceKind: "linear", sourceRef: linearProject, sourceParentRef: team });
  });

  test("POST /api/projects with an overlapping source is 409", async () => {
    const sourceRef = uniqueRepo();
    expect((await api("/api/projects", { method: "POST", json: newProject({ sourceRef }) })).status).toBe(201);
    const clash = await api("/api/projects", { method: "POST", json: newProject({ sourceRef, name: "Again" }) });
    expect(clash.status).toBe(409);
    expect(await clash.json()).toEqual({ error: expect.any(String) });

    const team = LINEAR_TEAM();
    expect((await api("/api/projects", { method: "POST", json: newProject({ sourceKind: "linear", sourceRef: team }) })).status).toBe(201);
    const inside = await api("/api/projects", {
      method: "POST",
      json: newProject({ sourceKind: "linear", sourceRef: crypto.randomUUID(), sourceParentRef: team }),
    });
    expect(inside.status).toBe(409);
  });

  test("POST validates its body (400)", async () => {
    const bad: Record<string, unknown>[] = [
      newProject({ extra: true }),
      newProject({ name: undefined }),
      newProject({ name: "" }),
      newProject({ sourceKind: "trello" }),
      newProject({ sourceRef: "not a repo" }),
      newProject({ sourceRef: "acme/shop/extra" }),
      newProject({ sourceKind: "linear", sourceRef: "ENG" }),
      newProject({ sourceKind: "linear", sourceRef: crypto.randomUUID(), sourceParentRef: "ENG" }),
      newProject({ sourceParentRef: crypto.randomUUID() }),
      newProject({ repo: "nope" }),
      newProject({ status: "archived" }),
      newProject({ settings: { models: { unknownStep: "x" } } }),
    ];
    for (const json of bad) {
      const res = await api("/api/projects", { method: "POST", json });
      expect(res.status, JSON.stringify(json)).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body)).toEqual(["error"]);
    }
    const notJson = await api("/api/projects", { method: "POST", body: "{nope", headers: { "Content-Type": "application/json" } });
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toEqual({ error: "invalid JSON body" });
  });

  test("PATCH changing status goes through the ProjectAgent's setPaused", async () => {
    const project = await seedProject();
    const stub = env.PROJECT_AGENT.getByName(project.id);

    const paused = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { status: "paused" } });
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as { project: Project }).project.status).toBe("paused");
    expect((await getProject(db, project.id))?.status).toBe("paused");
    // Only setPaused records when the pause started (in the agent's storage).
    expect(await runInDurableObject(stub, (_agent: ProjectAgent, state) => state.storage.get("pausedAt"))).toEqual(expect.any(Number));

    const resumed = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { status: "active" } });
    expect(((await resumed.json()) as { project: Project }).project.status).toBe("active");
    expect(await runInDurableObject(stub, (_agent: ProjectAgent, state) => state.storage.get("pausedAt"))).toBeUndefined();
  });

  test('PATCH settings accepts actionMode trusted and rejects "yolo"', async () => {
    const project = await seedProject();
    const ok = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { settings: { actionMode: "trusted" } } });
    expect(ok.status).toBe(200);
    expect((await getProject(db, project.id))?.settings).toEqual({ actionMode: "trusted" });
    const bad = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { settings: { actionMode: "yolo" } } });
    expect(bad.status).toBe(400);
  });

  test("settings accept buildBudgetUsd and registries, reject unknown registry", async () => {
    const project = await seedProject();
    const ok = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { settings: { buildBudgetUsd: 8, registries: ["npm", "pypi"] } } });
    expect(ok.status).toBe(200);
    expect((await getProject(db, project.id))?.settings).toEqual({ buildBudgetUsd: 8, registries: ["npm", "pypi"] });
    const bad = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { settings: { registries: ["maven"] } } });
    expect(bad.status).toBe(400);
    const tooBig = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { settings: { buildBudgetUsd: 5000 } } });
    expect(tooBig.status).toBe(400);
  });

  test("PATCH project accepts settings.ticketSync and rejects an unknown failure status", async () => {
    const project = await seedProject();
    const ticketSync = { building: "s-prog", prOpened: null, prMerged: "s-done", onFailure: { status: "previous", label: false, comment: true } };
    const ok = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { settings: { ticketSync } } });
    expect(ok.status).toBe(200);
    expect((await getProject(db, project.id))?.settings).toEqual({ ticketSync });
    const bad = await api(`/api/projects/${project.id}`, {
      method: "PATCH",
      json: { settings: { ticketSync: { ...ticketSync, onFailure: { status: "revert", label: true, comment: true } } } },
    });
    expect(bad.status).toBe(400);
    const empty = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { settings: { ticketSync: { ...ticketSync, building: "" } } } });
    expect(empty.status).toBe(400);
  });

  test("PATCH other fields go through updateProject, not the agent", async () => {
    const project = await seedProject();
    const res = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { name: "Renamed", contextMd: "Use pnpm." } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { project: Project }).project).toMatchObject({ name: "Renamed", contextMd: "Use pnpm.", status: "active" });
    const stub = env.PROJECT_AGENT.getByName(project.id);
    expect(await runInDurableObject(stub, (_agent: ProjectAgent, state) => state.storage.get("projectId"))).toBeUndefined();
  });

  test("a GitHub sourceRef and repo are stored in lowercase, on POST and PATCH", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const created = await api("/api/projects", { method: "POST", json: newProject({ sourceRef: `Acme/Shop-${suffix}`, repo: "Acme/Shop" }) });
    expect(created.status).toBe(201);
    const { project } = (await created.json()) as { project: Project };
    expect(project).toMatchObject({ sourceRef: `acme/shop-${suffix}`, repo: "acme/shop" });

    const patched = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { sourceRef: `ACME/Moved-${suffix}`, repo: "ACME/Moved" } });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { project: Project }).project).toMatchObject({ sourceRef: `acme/moved-${suffix}`, repo: "acme/moved" });
  });

  test("PATCH with an overlapping source is 409; a new source replaces the whole source", async () => {
    const taken = await seedProject();
    const project = await seedProject();
    const clash = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { sourceRef: taken.sourceRef } });
    expect(clash.status).toBe(409);
    expect((await getProject(db, project.id))?.sourceRef).toBe(project.sourceRef);

    const team = LINEAR_TEAM();
    const moved = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { sourceKind: "linear", sourceRef: team } });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as { project: Project }).project).toMatchObject({ sourceKind: "linear", sourceRef: team });
    // A kind change without a ref valid for the new kind is refused.
    const half = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { sourceKind: "github" } });
    expect(half.status).toBe(400);
  });

  test("PATCH validates and 404s", async () => {
    const project = await seedProject();
    expect((await api(`/api/projects/${project.id}`, { method: "PATCH", json: { id: "x" } })).status).toBe(400);
    expect((await api(`/api/projects/${project.id}`, { method: "PATCH", json: { status: "gone" } })).status).toBe(400);
    expect((await api(`/api/projects/${MISSING}`, { method: "PATCH", json: { name: "x" } })).status).toBe(404);
    expect((await api(`/api/projects/not-an-id`, { method: "PATCH", json: { name: "x" } })).status).toBe(404);
  });

  test("POST /api/projects saves icon, description and links, with defaults when omitted", async () => {
    const links = [{ name: "Docs", url: "https://docs.example.com/shop" }];
    const res = await api("/api/projects", { method: "POST", json: newProject({ icon: "wave", description: "The shop", links }) });
    expect(res.status).toBe(201);
    const { project } = (await res.json()) as { project: Project };
    expect(project).toMatchObject({ icon: "wave", description: "The shop", links, archivedAt: null });
    expect(await getProject(db, project.id)).toMatchObject({ icon: "wave", description: "The shop", links, archivedAt: null });

    const plain = await api("/api/projects", { method: "POST", json: newProject({ sourceRef: uniqueRepo() }) });
    expect(((await plain.json()) as { project: Project }).project).toMatchObject({ icon: "pebble", description: "", links: [], archivedAt: null });
  });

  test("PATCH saves icon, description and links", async () => {
    const project = await seedProject();
    const links = [{ name: "Board", url: "http://board.example.com" }];
    const res = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { icon: "star", description: "Hi", links } });
    expect(res.status).toBe(200);
    expect(await getProject(db, project.id)).toMatchObject({ icon: "star", description: "Hi", links });
  });

  test("links must be http(s)", async () => {
    const project = await seedProject();
    for (const url of ["javascript:alert(1)", "ftp://files.example.com/x", "not a url"]) {
      const links = [{ name: "x", url }];
      expect((await api("/api/projects", { method: "POST", json: newProject({ links }) })).status, url).toBe(400);
      expect((await api(`/api/projects/${project.id}`, { method: "PATCH", json: { links } })).status, url).toBe(400);
    }
    expect((await api(`/api/projects/${project.id}`, { method: "PATCH", json: { links: [{ name: "", url: "https://a.example" }] } })).status).toBe(400);
  });

  test("icon must be one of the eight", async () => {
    const project = await seedProject();
    expect((await api("/api/projects", { method: "POST", json: newProject({ icon: "square" }) })).status).toBe(400);
    expect((await api(`/api/projects/${project.id}`, { method: "PATCH", json: { icon: "square" } })).status).toBe(400);
    for (const icon of ICON_NAMES) {
      expect((await api(`/api/projects/${project.id}`, { method: "PATCH", json: { icon } })).status, icon).toBe(200);
    }
  });

  test("archiving a project with work in progress is refused", async () => {
    const project = await seedProject();
    const { item } = await upsertItem(db, project.id, { kind: "github", externalId: "31", externalKey: "#31", externalUrl: "https://github.com/acme/shop/issues/31", title: "Busy" });
    await setItem(db, item.id, { state: "building" });

    const res = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { archived: true } });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("#31");
    expect(await getProject(db, project.id)).toMatchObject({ archivedAt: null, status: "active" });
  });

  test("archiving pauses the project and sets archivedAt; unarchiving clears it and leaves it paused", async () => {
    const project = await seedProject();
    const { item } = await upsertItem(db, project.id, { kind: "github", externalId: "32", externalKey: "#32", externalUrl: "https://github.com/acme/shop/issues/32", title: "Done" });
    await setItem(db, item.id, { state: "merged" });

    const archived = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { archived: true } });
    expect(archived.status).toBe(200);
    const body = ((await archived.json()) as { project: Project }).project;
    expect(body).toMatchObject({ archivedAt: expect.any(Number), status: "paused" });
    expect(await getProject(db, project.id)).toMatchObject({ archivedAt: body.archivedAt, status: "paused" });

    const restored = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { archived: false } });
    expect(restored.status).toBe(200);
    expect(((await restored.json()) as { project: Project }).project).toMatchObject({ archivedAt: null, status: "paused" });
  });

  test("PATCH status active on an archived project is refused", async () => {
    const project = await seedProject();
    expect((await api(`/api/projects/${project.id}`, { method: "PATCH", json: { archived: true } })).status).toBe(200);

    const res = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { status: "active" } });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Unarchive the project first." });
    expect(await getProject(db, project.id)).toMatchObject({ archivedAt: expect.any(Number), status: "paused" });

    // Unarchiving in the same request may resume it.
    const both = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { archived: false, status: "active" } });
    expect(both.status).toBe(200);
    expect(await getProject(db, project.id)).toMatchObject({ archivedAt: null, status: "active" });
  });

  test("a setPaused failure leaves the project not archived", async () => {
    const project = await seedProject();
    const stub = env.PROJECT_AGENT.getByName(project.id);
    const getByName = env.PROJECT_AGENT.getByName.bind(env.PROJECT_AGENT);
    vi.spyOn(env.PROJECT_AGENT, "getByName").mockImplementation((name: string) => {
      if (name !== project.id) return getByName(name);
      return new Proxy(stub, {
        get(target, prop, receiver) {
          if (prop === "setPaused") return async () => { throw new Error("agent unreachable"); };
          return Reflect.get(target, prop, receiver);
        },
      });
    });

    const res = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { archived: true } });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await getProject(db, project.id)).toMatchObject({ archivedAt: null });
  });
});

describe("the Origin check (CSRF and cross-site WebSocket hijacking)", () => {
  test("an unsafe method with a cross-site Origin is 403", async () => {
    const project = await seedProject();
    const cases = [
      api("/api/projects", { method: "POST", json: newProject(), origin: "https://evil.example" }),
      api(`/api/projects/${project.id}`, { method: "PATCH", json: { name: "pwned" }, origin: "https://evil.example" }),
      api(`/api/projects/${project.id}/chats`, { method: "POST", origin: "https://evil.example" }),
      api("/api/projects", { method: "DELETE", origin: "http://factory.test" }),
    ];
    for (const res of await Promise.all(cases)) {
      expect(res.status).toBe(403);
      expect(Object.keys((await res.json()) as object)).toEqual(["error"]);
    }
    expect((await getProject(db, project.id))?.name).toBe("Seeded");
  });

  test("an unsafe method with neither Origin nor Sec-Fetch-Site is 403", async () => {
    const project = await seedProject();
    expect((await api(`/api/projects/${project.id}/chats`, { method: "POST", origin: null })).status).toBe(403);
    expect((await api("/api/projects", { method: "POST", json: newProject(), origin: null })).status).toBe(403);
  });

  test("Sec-Fetch-Site: cross-site is 403 without a matching Origin", async () => {
    const project = await seedProject();
    const res = await api(`/api/projects/${project.id}/chats`, { method: "POST", origin: null, headers: { "Sec-Fetch-Site": "cross-site" } });
    expect(res.status).toBe(403);
    const sameSite = await api(`/api/projects/${project.id}/chats`, { method: "POST", origin: "https://other.factory.test", headers: { "Sec-Fetch-Site": "same-site" } });
    expect(sameSite.status).toBe(403);
  });

  test("the chat WebSocket upgrade with a foreign Origin is 403 and never reaches the agent", async () => {
    const project = await seedProject();
    const res = await api(`/api/projects/${project.id}/chat`, { headers: { Upgrade: "websocket" }, origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(res.webSocket).toBeNull();
    const none = await api(`/api/projects/${project.id}/chat`, { headers: { Upgrade: "websocket" }, origin: null });
    expect(none.status).toBe(403);
  });

  test("same-origin requests pass, by Origin or by Sec-Fetch-Site", async () => {
    const project = await seedProject();
    expect((await api(`/api/projects/${project.id}/chats`, { method: "POST" })).status).toBe(201);
    const bySecFetch = await api(`/api/projects/${project.id}/chats`, { method: "POST", origin: null, headers: { "Sec-Fetch-Site": "same-origin" } });
    expect(bySecFetch.status).toBe(201);
    const ws = await api(`/api/projects/${project.id}/chat`, { headers: { Upgrade: "websocket" } });
    expect(ws.status).toBe(101);
    (ws.webSocket as WebSocket).accept();
    (ws.webSocket as WebSocket).close();
    // Safe methods don't need an Origin.
    expect((await api("/api/projects", { origin: null })).status).toBe(200);
  });

  test("Access is still checked first", async () => {
    const res = await SELF.fetch("https://factory.test/api/projects", { method: "POST", headers: { Origin: "https://evil.example" }, body: "{}" });
    expect(res.status).toBe(401);
  });
});

describe("items and chats", () => {
  test("GET /api/projects/:id/items lists the project's items", async () => {
    const project = await seedProject();
    const { item } = await upsertItem(db, project.id, { kind: "github", externalId: "7", externalKey: "#7", externalUrl: "https://github.com/acme/shop/issues/7", title: "Seven" });
    const res = await api(`/api/projects/${project.id}/items`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { updatedAt: number }[] };
    expect(body).toEqual({ items: [{ ...item, needsAttention: null, budgetReason: null, run: null, syncState: "in_sync" }] });
    // Last activity for the queue page.
    expect(body.items[0].updatedAt).toEqual(expect.any(Number));
    expect(body.items[0].updatedAt).toBeGreaterThan(0);
    expect((await api(`/api/projects/${MISSING}/items`)).status).toBe(404);
  });

  test("GET /api/items/:id returns the item, its events and its model calls", async () => {
    const project = await seedProject();
    const { item } = await upsertItem(db, project.id, { kind: "github", externalId: "8", externalKey: "#8", externalUrl: "https://github.com/acme/shop/issues/8", title: "Eight" });
    await appendEvent(db, item.id, "entered", { via: "label" });
    await recordModelCall(db, { itemId: item.id, step: "triage", model: "m", inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 });

    const res = await api(`/api/items/${item.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { item: { id: string; costUsd: number; updatedAt: number }; events: { kind: string }[]; modelCalls: { step: string; costUsd: number }[] };
    expect(body.item).toMatchObject({ id: item.id, costUsd: 0.001, updatedAt: expect.any(Number) });
    expect(body.item.updatedAt).toBeGreaterThanOrEqual(item.updatedAt);
    expect(body.events.map((e) => e.kind)).toEqual(["entered"]);
    expect(body.modelCalls).toMatchObject([{ step: "triage", model: "m", inputTokens: 10, costUsd: 0.001 }]);
    expect((await api(`/api/items/${MISSING}`)).status).toBe(404);
  });

  test("items carry budgetReason: a budget pause, or a budget wait that is still the latest event and the item hasn't started", async () => {
    const project = await seedProject();
    const WAIT = "Waiting for budget: this week's $5.00 limit is nearly used (resets Monday).";
    const make = async (n: number, state: Item["state"]) => {
      const { item } = await upsertItem(db, project.id, { kind: "github", externalId: String(n), externalKey: `#${n}`, externalUrl: `https://github.com/acme/shop/issues/${n}`, title: `T${n}` });
      await setItem(db, item.id, { state });
      return item;
    };
    const wait = (id: string) => appendEvent(db, id, "budget_wait", { limit: "week", limitUsd: 5, spentUsd: 4.9, resetsAt: 1, timezone: "UTC", text: WAIT });

    const waiting = await make(1, "ready");
    await wait(waiting.id);
    // Something happened after the wait: it is no longer the reason.
    const moved = await make(2, "ready");
    await wait(moved.id);
    await appendEvent(db, moved.id, "ready", {});
    // The build started after the wait (no event is appended for that): the text would be stale.
    const building = await make(3, "building");
    await wait(building.id);
    await updateRun(db, (await createRun(db, building, { attempt: 1, budgetUsd: 5, branch: "phil/t3" })).id, { status: "running" });
    // A queued run still waits to start.
    const queued = await make(4, "building");
    await wait(queued.id);
    await createRun(db, queued, { attempt: 1, budgetUsd: 5, branch: "phil/t4" });
    // A run the factory budget paused shows its question.
    const paused = await make(5, "building");
    const pausedRun = await createRun(db, paused, { attempt: 1, budgetUsd: 5, branch: "phil/t5" });
    await updateRun(db, pausedRun.id, { status: "needs_you", question: "Paused: this week's budget ($5.00) is reached.", questionKind: "factory_budget" });
    // An ordinary question is not a budget reason.
    const asking = await make(6, "building");
    const askingRun = await createRun(db, asking, { attempt: 1, budgetUsd: 5, branch: "phil/t6" });
    await updateRun(db, askingRun.id, { status: "needs_you", question: "Which one?", questionKind: "ask" });

    const list = (await (await api(`/api/projects/${project.id}/items`)).json()) as { items: { id: string; budgetReason: unknown }[] };
    expect(new Map(list.items.map((i) => [i.id, i.budgetReason]))).toEqual(
      new Map<string, unknown>([
        [waiting.id, WAIT],
        [moved.id, null],
        [building.id, null],
        [queued.id, WAIT],
        [paused.id, "Paused: this week's budget ($5.00) is reached."],
        [asking.id, null],
      ]),
    );
  });

  test("items say whether they need attention: check_failed, parked, or null", async () => {
    const project = await seedProject();
    const make = async (n: number, state: Item["state"], kinds: string[], pendingSince: number | null = null) => {
      const { item } = await upsertItem(db, project.id, { kind: "github", externalId: String(n), externalKey: `#${n}`, externalUrl: `https://github.com/acme/shop/issues/${n}`, title: `T${n}` });
      await setItem(db, item.id, { state, pendingSince });
      for (const kind of kinds) await appendEvent(db, item.id, kind, {});
      return item.id;
    };
    const expected = new Map<string, unknown>([
      [await make(1, "checking", ["entered", "triaged", "check_failed"]), "check_failed"],
      [await make(2, "checking", ["entered", "triage_error", "post_failed", "triage_error", "triage_parked"]), "parked"],
      // Unparked, or a later pass that moved on, or a retry already scheduled: nothing to flag.
      [await make(3, "checking", ["triage_parked", "unparked"]), null],
      [await make(4, "waiting", ["check_failed", "triaged", "checked", "asked"]), null],
      [await make(5, "checking", ["check_failed"], Date.now()), null],
      // Ready and dropped items never need attention.
      [await make(6, "ready", ["check_failed"]), null],
      [await make(7, "dropped", ["triage_parked"]), null],
    ]);

    const list = (await (await api(`/api/projects/${project.id}/items`)).json()) as { items: { id: string; needsAttention: unknown }[] };
    expect(new Map(list.items.map((i) => [i.id, i.needsAttention]))).toEqual(expected);
    for (const [id, attention] of expected) {
      const detail = (await (await api(`/api/items/${id}`)).json()) as { item: { needsAttention: unknown } };
      expect(detail.item.needsAttention).toBe(attention);
    }
  });

  test("POST /api/projects/:id/chats creates a chat", async () => {
    const project = await seedProject();
    const res = await api(`/api/projects/${project.id}/chats`, { method: "POST" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { chat: { projectId: string; state: string } }).chat).toMatchObject({ projectId: project.id, state: "open" });
    expect((await api(`/api/projects/${MISSING}/chats`, { method: "POST" })).status).toBe(404);
  });

  test("the chat WebSocket upgrade reaches the project's agent behind Access", async () => {
    const project = await seedProject();
    const res = await api(`/api/projects/${project.id}/chat`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    const ws = res.webSocket as WebSocket;
    ws.accept();
    ws.close();

    expect((await api(`/api/projects/${project.id}/chat`)).status).toBe(426);
    expect((await api(`/api/projects/${MISSING}/chat`, { headers: { Upgrade: "websocket" } })).status).toBe(404);
  });

  test("a chat upgrade without Access is rejected before reaching the agent", async () => {
    const project = await seedProject();
    const res = await SELF.fetch(`https://factory.test/api/projects/${project.id}/chat`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(401);
    expect(res.webSocket).toBeNull();
  });

  test("a body that isn't declared as JSON is 415", async () => {
    const body = JSON.stringify(newProject());
    for (const contentType of [null, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp"]) {
      const headers: Record<string, string> = contentType === null ? {} : { "Content-Type": contentType };
      // Bytes, so fetch adds no Content-Type of its own (a string body would get text/plain).
      const res = await api("/api/projects", { method: "POST", body: new TextEncoder().encode(body), headers });
      expect(res.status, String(contentType)).toBe(415);
      expect(Object.keys((await res.json()) as object)).toEqual(["error"]);
    }
    const project = await seedProject();
    const patch = await api(`/api/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ name: "x" }), headers: { "Content-Type": "text/plain" } });
    expect(patch.status).toBe(415);
    const charset = await api("/api/projects", { method: "POST", body, headers: { "Content-Type": "application/json; charset=utf-8" } });
    expect(charset.status).toBe(201);
  });

  test("unknown routes and methods under /api", async () => {
    expect((await api("/api/nope")).status).toBe(404);
    expect((await api("/api/projects", { method: "DELETE" })).status).toBe(405);
  });
});

describe("following and steering a build", () => {
  let nextTicket = 1000;
  const MINUTE = 60_000;

  async function seedItem(project: Project, state: Item["state"]): Promise<Item> {
    const n = nextTicket++;
    const { item } = await upsertItem(db, project.id, { kind: "github", externalId: String(n), externalKey: `#${n}`, externalUrl: `https://github.com/acme/shop/issues/${n}`, title: `T${n}` });
    await setItem(db, item.id, { state });
    return item;
  }

  async function seedRun(item: Item, attempt: number, patch: Partial<Run> = {}): Promise<Run> {
    const run = await createRun(db, item, { attempt, budgetUsd: 5, branch: `phil/t${attempt}` });
    await updateRun(db, run.id, patch);
    return (await getRun(db, run.id)) as Run;
  }

  // The project's RunAgents, faked: they answer as the real one does, from the run's row.
  async function fakeRunAgents(project: Project, fault?: Error) {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const guard = async (method: string, args: unknown[]) => {
      calls.push({ method, args });
      if (fault) throw fault;
    };
    const stub = (runId: string) => ({
      start: async () => guard("start", [runId]),
      stop: async (reason: string) => guard("stop", [reason]),
      hold: async () => ACCEPTED,
      release: async () => {},
      nudge: async (text: string, from: string): Promise<RunReply> => {
        await guard("nudge", [text, from]);
        return ACCEPTED;
      },
      answer: async (text: string): Promise<RunReply> => {
        await guard("answer", [text]);
        const run = (await getRun(db, runId)) as Run;
        return run.status === "needs_you" && run.questionKind === "ask" ? ACCEPTED : refused("This run isn't waiting for an answer");
      },
      raiseBudget: async (usd: number): Promise<RunReply> => {
        await guard("raiseBudget", [usd]);
        const run = (await getRun(db, runId)) as Run;
        return usd > run.spentUsd ? ACCEPTED : refused(`The budget must be more than the $${run.spentUsd.toFixed(2)} already spent`);
      },
      resumeFromFactoryBudget: async (): Promise<RunReply> => {
        await guard("resumeFromFactoryBudget", []);
        return ACCEPTED;
      },
    });
    await runInDurableObject(env.PROJECT_AGENT.getByName(project.id), (agent: ProjectAgent) => {
      agent.hooks = { runAgent: stub };
    });
    return calls;
  }

  const post = (itemId: string, verb: string, json?: unknown) => api(`/api/items/${itemId}/${verb}`, { method: "POST", json: json ?? {} });
  const errorOf = async (res: Response) => ((await res.json()) as { error: string }).error;

  test("item detail includes run, feed and attempts; after= filters feed", async () => {
    const project = await seedProject();
    const item = await seedItem(project, "building");
    const first = await seedRun(item, 1, { status: "failed", outcome: "Build failed", startedAt: 1000, endedAt: 2000, spentUsd: 1.25 });
    const latest = await seedRun(item, 2, { status: "running", startedAt: 3000 });
    for (const text of ["one", "two", "three"]) await appendRunEvent(db, latest, "phil", text);
    await appendRunEvent(db, first, "phil", "from the first attempt");

    const res = await api(`/api/items/${item.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { run: Run; feed: RunEvent[]; runs: unknown[] };
    expect(body.run).toMatchObject({ id: latest.id, attempt: 2, status: "running" });
    expect(body.feed.map((e) => e.text)).toEqual(["one", "two", "three"]);
    // Each earlier attempt says what kind of run it was, and its PR (a revision shows as one of its PR).
    expect(body.runs).toEqual([
      { id: first.id, attempt: 1, kind: "build", prNumber: null, status: "failed", outcome: "Build failed", spentUsd: 1.25, startedAt: 1000, endedAt: 2000 },
    ]);

    const after = (await (await api(`/api/items/${item.id}?after=${body.feed[0].id}`)).json()) as { feed: RunEvent[] };
    expect(after.feed.map((e) => e.text)).toEqual(["two", "three"]);
    const none = (await (await api(`/api/items/${item.id}?after=${body.feed[2].id}`)).json()) as { feed: RunEvent[] };
    expect(none.feed).toEqual([]);

    for (const bad of ["abc", "-1", "1.5", "", "1e3", "99999999999999999999"]) {
      expect((await api(`/api/items/${item.id}?after=${bad}`)).status, bad).toBe(400);
    }

    const bare = await seedItem(project, "ready");
    expect(await (await api(`/api/items/${bare.id}`)).json()).toMatchObject({ run: null, feed: [], runs: [] });
  });

  test("the feed is capped at the latest 500 events when there is no after", async () => {
    const project = await seedProject();
    const item = await seedItem(project, "building");
    const run = await seedRun(item, 1, { status: "running", startedAt: 1 });
    await db.batch(Array.from({ length: 503 }, (_, i) => ({ sql: "INSERT INTO run_events (run_id, item_id, at, kind, text) VALUES (?, ?, ?, 'phil', ?)", params: [run.id, item.id, i, `e${i}`] })));

    const { feed } = (await (await api(`/api/items/${item.id}`)).json()) as { feed: RunEvent[] };
    expect(feed).toHaveLength(500);
    expect(feed[0].text).toBe("e3");
    expect(feed.at(-1)?.text).toBe("e502");
    const { feed: next } = (await (await api(`/api/items/${item.id}?after=${feed[496].id}`)).json()) as { feed: RunEvent[] };
    expect(next.map((e) => e.text)).toEqual(["e500", "e501", "e502"]);
  });

  test("items list flags stuck after 5 minutes quiet", async () => {
    const project = await seedProject();
    const now = Date.now();
    const quiet = await seedItem(project, "building");
    await seedRun(quiet, 1, { status: "running", stage: "build", startedAt: now - 20 * MINUTE, lastActivityAt: now - 6 * MINUTE, spentUsd: 0.5 });
    const busy = await seedItem(project, "building");
    await seedRun(busy, 1, { status: "running", startedAt: now - 20 * MINUTE, lastActivityAt: now - 4 * MINUTE });
    const asking = await seedItem(project, "building");
    await seedRun(asking, 1, { status: "needs_you", question: "Which page?", questionKind: "ask", startedAt: now - 30 * MINUTE, lastActivityAt: now - 25 * MINUTE });
    const done = await seedItem(project, "pr_open");
    await seedRun(done, 1, { status: "failed", startedAt: 1, lastActivityAt: 2, endedAt: 3, outcome: "The agent made no changes." });
    const pr = await seedItem(project, "pr_open");
    await seedRun(pr, 1, { status: "pr_open", startedAt: 1, lastActivityAt: 2, endedAt: 3, prUrl: "https://github.com/acme/shop/pull/9", prNumber: 9, draft: true });
    const none = await seedItem(project, "ready");

    const { items } = (await (await api(`/api/projects/${project.id}/items`)).json()) as { items: Array<{ id: string; run: Record<string, unknown> | null }> };
    const runOf = (item: Item) => items.find((i) => i.id === item.id)?.run;
    expect(runOf(quiet)).toEqual({ status: "running", stage: "build", startedAt: now - 20 * MINUTE, lastActivityAt: now - 6 * MINUTE, endedAt: null, spentUsd: 0.5, prUrl: null, draft: false, outcome: null, stuck: true, needsYou: false });
    expect(runOf(busy)).toMatchObject({ stuck: false, needsYou: false });
    expect(runOf(asking)).toMatchObject({ status: "needs_you", stuck: false, needsYou: true });
    expect(runOf(done)).toMatchObject({ status: "failed", outcome: "The agent made no changes.", stuck: false, needsYou: false });
    expect(runOf(pr)).toMatchObject({ status: "pr_open", prUrl: "https://github.com/acme/shop/pull/9", draft: true, endedAt: 3 });
    expect(runOf(none)).toBeNull();
  });

  test("items list shows each item's latest attempt", async () => {
    const project = await seedProject();
    const item = await seedItem(project, "building");
    await seedRun(item, 1, { status: "failed", startedAt: 1, endedAt: 2 });
    await seedRun(item, 2, { status: "queued" });
    const { items } = (await (await api(`/api/projects/${project.id}/items`)).json()) as { items: Array<{ run: { status: string } | null }> };
    expect(items.map((i) => i.run?.status)).toEqual(["queued"]);
  });

  test("answer requires needs_you (409 otherwise)", async () => {
    const project = await seedProject();
    const calls = await fakeRunAgents(project);
    const item = await seedItem(project, "building");
    const run = await seedRun(item, 1, { status: "running", startedAt: 1 });

    const refusal = await post(item.id, "answer", { text: "The cart page" });
    expect(refusal.status).toBe(409);
    expect(await errorOf(refusal)).toBe("This run isn't waiting for an answer");

    await updateRun(db, run.id, { status: "needs_you", question: "Which page?", questionKind: "ask" });
    const accepted = await post(item.id, "answer", { text: "The cart page" });
    expect(accepted.status).toBe(200);
    expect(calls.filter((c) => c.method === "answer").map((c) => c.args)).toEqual([["The cart page"], ["The cart page"]]);

    // An item with no build in progress.
    const idle = await seedItem(project, "ready");
    expect((await post(idle.id, "answer", { text: "x" })).status).toBe(409);
  });

  test("nudge text over 4000 chars is 400", async () => {
    const project = await seedProject();
    const calls = await fakeRunAgents(project);
    const item = await seedItem(project, "building");
    await seedRun(item, 1, { status: "running", startedAt: 1 });

    for (const text of ["x".repeat(4001), "", 5, undefined]) {
      expect((await post(item.id, "nudge", { text })).status, String(text).slice(0, 10)).toBe(400);
    }
    expect((await post(item.id, "nudge", { text: "y", extra: 1 })).status).toBe(400);
    expect(calls).toEqual([]);

    expect((await post(item.id, "nudge", { text: "x".repeat(4000) })).status).toBe(200);
    expect(calls).toEqual([{ method: "nudge", args: ["x".repeat(4000), "user"] }]);
  });

  test("retry forwards note", async () => {
    const project = await seedProject();
    await fakeRunAgents(project);
    const item = await seedItem(project, "failed");
    await seedRun(item, 1, { status: "failed", startedAt: 1, endedAt: 2 });

    expect((await post(item.id, "retry", { note: "x".repeat(4001) })).status).toBe(400);
    expect((await post(item.id, "retry", { note: "Use the cart page" })).status).toBe(200);

    const pending = await runInDurableObject(env.PROJECT_AGENT.getByName(project.id), (_agent: ProjectAgent, state) => state.storage.get(`retryNote:${item.id}`));
    expect(pending).toEqual({ note: "Use the cart page", after: 1 });

    // No note is fine, and an item that can't be retried is a 409.
    const other = await seedItem(project, "failed");
    expect((await post(other.id, "retry", {})).status).toBe(200);
    const building = await seedItem(project, "ready");
    expect((await post(building.id, "retry", {})).status).toBe(409);
  });

  test("budget must exceed spend (409)", async () => {
    const project = await seedProject();
    const calls = await fakeRunAgents(project);
    const item = await seedItem(project, "building");
    await seedRun(item, 1, { status: "needs_you", question: "Out of budget", questionKind: "budget", startedAt: 1, budgetUsd: 5, spentUsd: 5.02 });

    const refusal = await post(item.id, "budget", { usd: 5 });
    expect(refusal.status).toBe(409);
    expect(await errorOf(refusal)).toBe("The budget must be more than the $5.02 already spent");

    for (const usd of [0, -1, 1001, "5", undefined]) expect((await post(item.id, "budget", { usd })).status, String(usd)).toBe(400);
    expect(calls.map((c) => c.args)).toEqual([[5]]);

    expect((await post(item.id, "budget", { usd: 10 })).status).toBe(200);
  });

  test("start queues a ready item, and is a 409 for anything else", async () => {
    const project = await seedProject();
    await fakeRunAgents(project);
    const ready = await seedItem(project, "ready");
    expect((await post(ready.id, "start")).status).toBe(200);
    expect((await (await api(`/api/items/${ready.id}`)).json()) as { run: Run | null }).toMatchObject({ run: { attempt: 1 } });

    const waiting = await seedItem(project, "waiting");
    expect((await post(waiting.id, "start")).status).toBe(409);
    // Ready, but a run of it is still live.
    const live = await seedItem(project, "ready");
    await seedRun(live, 1, { status: "needs_you", questionKind: "ask", question: "?" });
    const res = await post(live.id, "start");
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("This item is already building");
  });

  // The project's agent writes to this ticket system instead of GitHub.
  async function fakeTickets(project: Project): Promise<FakeTicketAdapter> {
    const tickets = new FakeTicketAdapter();
    await runInDurableObject(env.PROJECT_AGENT.getByName(project.id), (agent: ProjectAgent) => {
      agent.hooks = { ...agent.hooks, adapter: () => tickets };
    });
    return tickets;
  }

  const STOP = { reason: "Taking this over", statusId: null, keepInQueue: false };

  test("stop ends the item's run, and posts the reason", async () => {
    const project = await seedProject();
    const calls = await fakeRunAgents(project);
    const tickets = await fakeTickets(project);
    const item = await seedItem(project, "building");
    await seedRun(item, 1, { status: "running", startedAt: 1 });

    expect((await post(item.id, "stop", STOP)).status).toBe(200);
    expect(calls).toEqual([{ method: "stop", args: ["user"] }]);
    expect(tickets.postedComments.map((c) => [c.externalId, c.body])).toEqual([[item.externalId, "Taking this over"]]);
    // A ready item with no run can be stopped too.
    const idle = await seedItem(project, "ready");
    expect((await post(idle.id, "stop", STOP)).status).toBe(200);
  });

  test("POST stop without a reason is 400; a dropped or merged item is 409", async () => {
    const project = await seedProject();
    const calls = await fakeRunAgents(project);
    await fakeTickets(project);
    const item = await seedItem(project, "building");
    await seedRun(item, 1, { status: "running", startedAt: 1 });

    for (const body of [
      {},
      { statusId: null, keepInQueue: false },
      { ...STOP, reason: "   " },
      { ...STOP, reason: "x".repeat(2001) },
      { ...STOP, statusId: "" },
      { ...STOP, statusId: "s".repeat(201) },
      { reason: "x", keepInQueue: false },
      { ...STOP, keepInQueue: "yes" },
      { ...STOP, extra: 1 },
    ]) {
      expect((await post(item.id, "stop", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toEqual([]);

    for (const state of ["dropped", "merged"] as const) {
      const done = await seedItem(project, state);
      const res = await post(done.id, "stop", STOP);
      expect(res.status, state).toBe(409);
      expect(await errorOf(res)).toBe("Only an item Phil is working on can be stopped");
    }
  });

  test("a stop whose statuses can't be read is a 502 that says so", async () => {
    const project = await seedProject();
    await fakeRunAgents(project);
    const tickets = await fakeTickets(project);
    const item = await seedItem(project, "building");
    tickets.failNext("listStatuses");

    const res = await post(item.id, "stop", { ...STOP, statusId: "s-todo" });
    expect(res.status).toBe(502);
    expect(await errorOf(res)).toBe("Phil couldn't read this ticket's statuses. Try again.");
  });

  test("GET ticket-statuses gives the ticket's statuses and the default; unreadable statuses are 502", async () => {
    const project = await seedProject();
    const tickets = await fakeTickets(project);
    const item = await seedItem(project, "building");
    tickets.tickets.push(linearTicket(1, { externalId: item.externalId }));
    tickets.statusOf.set(item.externalId, "s-prog");

    const res = await api(`/api/items/${item.id}/ticket-statuses`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ statuses: LINEAR_STATUSES, defaultStatusId: "s-prog" });

    tickets.failNext("getStatus");
    const failed = await api(`/api/items/${item.id}/ticket-statuses`);
    expect(failed.status).toBe(502);
    expect(await errorOf(failed)).toBe("Phil couldn't read this ticket's statuses. Try again.");

    expect((await api(`/api/items/${MISSING}/ticket-statuses`)).status).toBe(404);
    expect((await api(`/api/items/${item.id}/ticket-statuses`, { method: "POST", json: {} })).status).toBe(405);
  });

  // The item's ticket queue: an item with a row failed, one with a row waiting for another try, one with nothing wrong.
  async function syncRows(project: Project) {
    const ok = await seedItem(project, "building");
    const retrying = await seedItem(project, "building");
    const failed = await seedItem(project, "building");
    const idOf = async (itemId: string, key: string) => (await db.first<{ id: string }>("SELECT id FROM ticket_updates WHERE item_id = ? AND idempotency_key = ?", [itemId, key]))?.id as string;
    await enqueueTicketUpdates(db, ok, [{ key: `ok-${ok.id}`, kind: "comment", body: "Started building." }], 1000);
    await enqueueTicketUpdates(db, retrying, [{ key: `r-${retrying.id}`, kind: "comment", body: "Started building." }], 1000);
    await markRetry(db, await idOf(retrying.id, `r-${retrying.id}`), { attempts: 2, nextAttemptAt: 9000, error: "HTTP 503" });
    await enqueueTicketUpdates(db, failed, [{ key: `f1-${failed.id}`, kind: "comment", body: "first" }, { key: `f2-${failed.id}`, kind: "add_label", label: "phil-building" }], 1000);
    await markFailed(db, await idOf(failed.id, `f1-${failed.id}`), { attempts: 27, error: "HTTP 500 first" });
    await markFailed(db, await idOf(failed.id, `f2-${failed.id}`), { attempts: 27, error: "HTTP 500 second" });
    // Newest first: f2 was made after f1.
    await db.run("UPDATE ticket_updates SET created_at = 2000 WHERE idempotency_key = ?", [`f2-${failed.id}`]);
    return { ok, retrying, failed };
  }

  test("the queue and the item show in_sync, retrying and failed", async () => {
    const project = await seedProject();
    const { ok, retrying, failed } = await syncRows(project);
    // A superseded row (its ticket was deleted) is neither failed nor retrying.
    const gone = await seedItem(project, "dropped");
    await enqueueTicketUpdates(db, gone, [{ key: `g-${gone.id}`, kind: "comment", body: "x" }], 1000);
    await db.run("UPDATE ticket_updates SET status = 'superseded', attempts = 3 WHERE item_id = ?", [gone.id]);

    const list = (await (await api(`/api/projects/${project.id}/items`)).json()) as { items: { id: string; syncState: string }[] };
    const expected = new Map([[ok.id, "in_sync"], [retrying.id, "retrying"], [failed.id, "failed"], [gone.id, "in_sync"]]);
    expect(new Map(list.items.map((i) => [i.id, i.syncState]))).toEqual(expected);
    for (const [id, state] of expected) {
      const detail = (await (await api(`/api/items/${id}`)).json()) as { sync: { state: string } };
      expect(detail.sync.state, id).toBe(state);
    }
  });

  test("the item lists its failed updates with their errors", async () => {
    const project = await seedProject();
    const { ok, retrying, failed } = await syncRows(project);

    const detail = (await (await api(`/api/items/${failed.id}`)).json()) as { sync: { state: string; failed: { id: string; kind: string; lastError: string | null; createdAt: number }[] } };
    expect(detail.sync.state).toBe("failed");
    expect(detail.sync.failed.map(({ id, ...rest }) => (typeof id === "string" ? rest : null))).toEqual([
      { kind: "add_label", lastError: "HTTP 500 second", createdAt: 2000 },
      { kind: "comment", lastError: "HTTP 500 first", createdAt: 1000 },
    ]);
    // Only failed rows are listed: a row waiting for another try is not.
    for (const item of [ok, retrying]) {
      expect(((await (await api(`/api/items/${item.id}`)).json()) as { sync: { failed: unknown[] } }).sync.failed).toEqual([]);
    }
  });

  test("POST sync with nothing failed is 409, and an unknown item is 404", async () => {
    const project = await seedProject();
    await fakeTickets(project);
    const item = await seedItem(project, "building");
    const res = await post(item.id, "sync");
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("Nothing to retry");
    expect((await post(MISSING, "sync")).status).toBe(404);
  });

  test("POST sync re-sends the failed updates", async () => {
    const project = await seedProject();
    const tickets = await fakeTickets(project);
    const { failed } = await syncRows(project);
    tickets.tickets.push(linearTicket(1, { externalId: failed.externalId }));
    const res = await post(failed.id, "sync");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(((await (await api(`/api/items/${failed.id}`)).json()) as { sync: { state: string } }).sync.state).toBe("in_sync");
  });

  test("GET ticket-sync returns the team's statuses, the defaults and saved false for a project with none saved", async () => {
    const project = await seedProject({ sourceKind: "linear", sourceRef: LINEAR_TEAM() });
    const tickets = await fakeTickets(project);

    const res = await api(`/api/projects/${project.id}/ticket-sync`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      statuses: LINEAR_STATUSES,
      settings: { building: "s-prog", prOpened: "s-rev", prMerged: "s-done", onFailure: { status: "keep", label: true, comment: true } },
      saved: false,
    });

    tickets.failNext("listStatuses");
    // The statuses read a moment ago are kept for an hour.
    expect((await api(`/api/projects/${project.id}/ticket-sync`)).status).toBe(200);
    const fresh = await seedProject({ sourceKind: "linear", sourceRef: LINEAR_TEAM() });
    (await fakeTickets(fresh)).failNext("listStatuses");
    const failed = await api(`/api/projects/${fresh.id}/ticket-sync`);
    expect(failed.status).toBe(502);
    expect(await errorOf(failed)).toBe("Phil couldn't read the team's statuses. Try again.");

    expect((await api(`/api/projects/${MISSING}/ticket-sync`)).status).toBe(404);
    expect((await api(`/api/projects/${project.id}/ticket-sync`, { method: "POST", json: {} })).status).toBe(405);
  });

  test("an unreachable build is a plain 502, never the internal error", async () => {
    const project = await seedProject();
    await fakeRunAgents(project, new Error("RunAgent exploded at 10.0.0.7 secret-token"));
    const item = await seedItem(project, "building");
    await seedRun(item, 1, { status: "running", startedAt: 1 });

    for (const [verb, json] of [["nudge", { text: "x" }], ["answer", { text: "x" }], ["budget", { usd: 9 }]] as const) {
      const res = await post(item.id, verb, json);
      expect(res.status, verb).toBe(502);
      expect(await res.json()).toEqual({ error: "Couldn't reach the build. Try again." });
    }
  });

  test("the verbs need an existing item, a known verb and POST", async () => {
    const project = await seedProject();
    const item = await seedItem(project, "building");
    expect((await post(MISSING, "stop")).status).toBe(404);
    expect((await post("not-a-uuid", "stop")).status).toBe(404);
    expect((await post(item.id, "explode")).status).toBe(404);
    expect((await api(`/api/items/${item.id}/stop`)).status).toBe(405);
    expect((await api(`/api/items/${item.id}`, { method: "POST", json: {} })).status).toBe(405);
    const noBody = await api(`/api/items/${item.id}/nudge`, { method: "POST", body: new TextEncoder().encode('{"text":"x"}') });
    expect(noBody.status).toBe(415);
    const noAccess = await SELF.fetch(`https://factory.test/api/items/${item.id}/stop`, { method: "POST", headers: { Origin: ORIGIN } });
    expect(noAccess.status).toBe(401);
  });
});

describe("chat attachments", () => {
  const upload = (projectId: string, body: BodyInit, name?: string, extra: RequestInit & { origin?: string | null } = {}) =>
    api(`/api/projects/${projectId}/attachments`, {
      method: "POST",
      body,
      ...extra,
      headers: name === undefined ? undefined : { "X-Filename": encodeURIComponent(name) },
    });
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  test("uploads a text file: 201, the reference, and the object in R2", async () => {
    const project = await seedProject();
    const res = await upload(project.id, "0123456789", "my notes.txt");
    expect(res.status).toBe(201);
    const { attachment } = (await res.json()) as { attachment: { id: string; name: string; kind: string; mime: string; size: number; lines: number } };
    expect(attachment).toMatchObject({ name: "my notes.txt", kind: "text", mime: "text/plain", size: 10, lines: 1 });
    expect(Object.keys(attachment).sort()).toEqual(["id", "kind", "lines", "mime", "name", "size"]);
    expect(await (await env.ATTACHMENTS.get(`${project.id}/${attachment.id}`))?.text()).toBe("0123456789");
  });

  test("an upload arms the project's alarm so an unsent file is swept", async () => {
    const project = await seedProject();
    const stub = env.PROJECT_AGENT.getByName(project.id);
    const alarmAt = () => runInDurableObject(stub, (_agent: ProjectAgent, state) => state.storage.getAlarm());
    expect(await alarmAt()).toBeNull();
    const before = Date.now();
    expect((await upload(project.id, "hello", "a.txt")).status).toBe(201);
    const at = await alarmAt();
    expect(at).toBeGreaterThanOrEqual(before + 25 * 3_600_000);
    expect(at).toBeLessThan(Date.now() + 25 * 3_600_000 + 1);
    // A refused upload arms nothing.
    const other = await seedProject();
    expect((await upload(other.id, new Uint8Array([0, 1, 2]), "x.bin")).status).toBe(415);
    expect(await runInDurableObject(env.PROJECT_AGENT.getByName(other.id), (_a: ProjectAgent, s) => s.storage.getAlarm())).toBeNull();
  });

  test("an image is judged by its bytes, whatever the name or Content-Type", async () => {
    const project = await seedProject();
    const res = await upload(project.id, PNG, "picture.txt", { headers: { "Content-Type": "text/plain" } });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { attachment: { kind: string; mime: string } }).attachment).toMatchObject({ kind: "image", mime: "image/png" });
  });

  test("a text file over 2 MB is a 413 with the size", async () => {
    const project = await seedProject();
    const res = await upload(project.id, new Uint8Array(2 * 1024 * 1024 + 1).fill(0x61), "build.log");
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "build.log is 2.0 MB; text files can be up to 2 MB." });
  });

  test("binary bytes are a 415", async () => {
    const project = await seedProject();
    const res = await upload(project.id, new Uint8Array([0, 159, 146, 150, 0, 255]), "x.bin");
    expect(res.status).toBe(415);
    expect(await res.json()).toEqual({ error: "x.bin isn't a text file or a PNG, JPEG, GIF or WebP image." });
  });

  test("an upload needs an existing project and the same origin", async () => {
    const project = await seedProject();
    expect((await upload(project.id, "hello", "a.txt", { origin: "https://evil.example" })).status).toBe(403);
    expect((await upload(crypto.randomUUID(), "hello", "a.txt")).status).toBe(404);
    expect((await upload("not-a-uuid", "hello", "a.txt")).status).toBe(404);
    expect((await api(`/api/projects/${project.id}/attachments`)).status).toBe(405);
  });

  test("serves a text file as plain text, inline, never sniffed", async () => {
    const project = await seedProject();
    const { attachment } = (await (await upload(project.id, "<script>alert(1)</script>", "page.html")).json()) as { attachment: { id: string } };
    const res = await api(`/api/attachments/${attachment.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toMatch(/^inline/);
    expect(res.headers.get("content-disposition")).toContain("page.html");
    expect(await res.text()).toBe("<script>alert(1)</script>");
  });

  test("serves an image with its stored type", async () => {
    const project = await seedProject();
    const { attachment } = (await (await upload(project.id, PNG, "shot.png")).json()) as { attachment: { id: string } };
    const res = await api(`/api/attachments/${attachment.id}`);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  });

  test("an unknown id, or a file of an archived project, is a 404", async () => {
    expect((await api(`/api/attachments/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await api("/api/attachments/not-a-uuid")).status).toBe(404);
    expect((await api(`/api/attachments/${crypto.randomUUID()}`, { method: "POST", json: {} })).status).toBe(405);
    const project = await seedProject();
    const { attachment } = (await (await upload(project.id, "hello", "a.txt")).json()) as { attachment: { id: string } };
    await db.run("UPDATE projects SET archived_at = ? WHERE id = ?", [Date.now(), project.id]);
    expect((await api(`/api/attachments/${attachment.id}`)).status).toBe(404);
  });
});
