import { SELF, applyD1Migrations, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { clearAccessKeyCache } from "../src/access";
import { appendEvent, createProject, getProject, recordModelCall, upsertItem, type Project } from "../src/db/repo";
import { d1Sql } from "../src/db/sql";
import type { ProjectAgent } from "../src/project-agent";
import { CERTS_URL, type AccessKey, accessJwt, accessKey, jwksRoute, mockFetch } from "./support/access";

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

async function api(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Cf-Access-Jwt-Assertion", await accessJwt(key));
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

  test("PATCH other fields go through updateProject, not the agent", async () => {
    const project = await seedProject();
    const res = await api(`/api/projects/${project.id}`, { method: "PATCH", json: { name: "Renamed", contextMd: "Use pnpm." } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { project: Project }).project).toMatchObject({ name: "Renamed", contextMd: "Use pnpm.", status: "active" });
    const stub = env.PROJECT_AGENT.getByName(project.id);
    expect(await runInDurableObject(stub, (_agent: ProjectAgent, state) => state.storage.get("projectId"))).toBeUndefined();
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
});

describe("items and chats", () => {
  test("GET /api/projects/:id/items lists the project's items", async () => {
    const project = await seedProject();
    const { item } = await upsertItem(db, project.id, { kind: "github", externalId: "7", externalKey: "#7", externalUrl: "https://github.com/acme/shop/issues/7", title: "Seven" });
    const res = await api(`/api/projects/${project.id}/items`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [item] });
    expect((await api(`/api/projects/${MISSING}/items`)).status).toBe(404);
  });

  test("GET /api/items/:id returns the item, its events and its model calls", async () => {
    const project = await seedProject();
    const { item } = await upsertItem(db, project.id, { kind: "github", externalId: "8", externalKey: "#8", externalUrl: "https://github.com/acme/shop/issues/8", title: "Eight" });
    await appendEvent(db, item.id, "entered", { via: "label" });
    await recordModelCall(db, { itemId: item.id, step: "triage", model: "m", inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.001 });

    const res = await api(`/api/items/${item.id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { item: { id: string; costUsd: number }; events: { kind: string }[]; modelCalls: { step: string; costUsd: number }[] };
    expect(body.item).toMatchObject({ id: item.id, costUsd: 0.001 });
    expect(body.events.map((e) => e.kind)).toEqual(["entered"]);
    expect(body.modelCalls).toMatchObject([{ step: "triage", model: "m", inputTokens: 10, costUsd: 0.001 }]);
    expect((await api(`/api/items/${MISSING}`)).status).toBe(404);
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

  test("unknown routes and methods under /api", async () => {
    expect((await api("/api/nope")).status).toBe(404);
    expect((await api("/api/projects", { method: "DELETE" })).status).toBe(405);
  });
});
