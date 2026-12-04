import { SELF, adminSecretsStore, applyD1Migrations, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createProject, createRun, getItem, getRun, listEvents, listItems, setItem, updateRun, upsertItem, type Project, type SourceKind } from "../src/db/repo";
import { type SqlDb, d1Sql } from "../src/db/sql";
import type { ProjectAgent } from "../src/project-agent";
import { clearLinearActorCache, clearLinearTokenCache } from "../src/tickets/linear";
import issuesLabeled from "./fixtures/github/issues_labeled.json";
import pullRequestClosedMerged from "./fixtures/github/pull_request_closed_merged.json";
import pullRequestOpened from "./fixtures/github/pull_request_opened.json";
import commentMention from "./fixtures/linear/comment_mention.json";
import commentPlain from "./fixtures/linear/comment_plain.json";
import issueCreatedWithPhil from "./fixtures/linear/issue_created_with_phil.json";
import { mockFetch, type SeenRequest } from "./support/access";

// Test-only secrets, generated here; the Worker reads them through its Secrets Store bindings.
const GITHUB_SECRET = `gh-${crypto.randomUUID()}`;
const LINEAR_SECRET = `lin-${crypto.randomUUID()}`;
const LINEAR_TOKEN = `tok-${crypto.randomUUID()}`;
const ISSUE = commentPlain.data.issueId;

const db = d1Sql(env.DB);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
  for (const [binding, value] of [
    [env.GITHUB_WEBHOOK_SECRET, GITHUB_SECRET],
    [env.LINEAR_WEBHOOK_SECRET, LINEAR_SECRET],
    [env.LINEAR_CLIENT_SECRET, `client-${crypto.randomUUID()}`],
  ] as const) {
    using admin = adminSecretsStore(binding);
    await admin.create(value);
  }
});

beforeEach(() => {
  clearLinearTokenCache();
  clearLinearActorCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
}

async function github(event: string, payload: unknown, opts: { signature?: string | null; delivery?: string } = {}): Promise<Response> {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { "X-GitHub-Event": event, "X-GitHub-Delivery": opts.delivery ?? crypto.randomUUID() };
  const signature = opts.signature === undefined ? `sha256=${await hmac(body, GITHUB_SECRET)}` : opts.signature;
  if (signature !== null) headers["X-Hub-Signature-256"] = signature;
  return SELF.fetch("https://factory.test/webhooks/github", { method: "POST", headers, body });
}

async function linear(payload: Record<string, unknown>, opts: { signature?: string; delivery?: string } = {}): Promise<Response> {
  const body = JSON.stringify({ ...payload, webhookTimestamp: Date.now() });
  return SELF.fetch("https://factory.test/webhooks/linear", {
    method: "POST",
    headers: { "Linear-Signature": opts.signature ?? (await hmac(body, LINEAR_SECRET)), "Linear-Delivery": opts.delivery ?? crypto.randomUUID() },
    body,
  });
}

/** issues_labeled (phil) on a repo of our choosing. */
function labeledOn(repo: string) {
  return { ...issuesLabeled, repository: { ...issuesLabeled.repository, full_name: repo } };
}

async function seedProject(sourceKind: SourceKind, sourceRef: string, sourceParentRef?: string): Promise<Project> {
  return createProject(db, {
    name: "Hooked",
    sourceKind,
    sourceRef,
    ...(sourceParentRef ? { sourceParentRef } : {}),
    repo: "acme/shop",
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: {},
  });
}

const uniqueRepo = () => `acme/hook-${crypto.randomUUID().slice(0, 8)}`;

async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out waiting");
}

const unroutedFor = (ref: string) =>
  db.all<{ item_id: string | null; detail_json: string }>(
    "SELECT item_id, detail_json FROM item_events WHERE kind = 'unrouted' AND json_extract(detail_json, '$.source.ref') = ?",
    [ref],
  );

const delivered = (deliveryId: string) => db.first<{ source: string }>("SELECT source FROM deliveries WHERE delivery_id = ?", [deliveryId]);

const GRAPHQL = "https://api.linear.app/graphql";
// The actor's user lookup answers with this unless a test says otherwise: a workspace member who isn't a guest.
const MEMBER = { guest: false, active: true, app: false };
type LinearUser = { guest: boolean; active: boolean; app: boolean } | "error";

/** Linear's token endpoint and GraphQL API, answering the routing lookup for ISSUE and the actor's user lookup. */
function mockLinear(issue: { team: { id: string }; project: { id: string } | null } | null, user: LinearUser = MEMBER) {
  return mockFetch({
    "https://api.linear.app/oauth/token": () => Response.json({ access_token: LINEAR_TOKEN, expires_in: 3600 }),
    [GRAPHQL]: async (request) => {
      const sent = (await request.json()) as { query: string; variables: Record<string, unknown> };
      if (sent.query.includes("user(id:")) {
        if (user === "error") return new Response("upstream failed", { status: 500 });
        return Response.json({ data: { user: { id: sent.variables.id, ...user } } });
      }
      return Response.json(
        issue
          ? { data: { issue: { ...issue, identifier: "ENG-123", url: "https://linear.app/acme/issue/ENG-123", title: "Crash on empty input" } } }
          : { data: null, errors: [{ message: "Entity not found: Issue" }] },
      );
    },
  });
}

const userLookups = (seen: SeenRequest[]) =>
  seen.filter((r) => r.url === GRAPHQL && r.body.includes("user(id:")).map((r) => JSON.parse(r.body) as { query: string; variables: Record<string, unknown> });

const eventsByActor = (kind: string, actorId: string) =>
  db.all<{ item_id: string | null; detail_json: string }>(
    "SELECT item_id, detail_json FROM item_events WHERE kind = ? AND json_extract(detail_json, '$.actorId') = ?",
    [kind, actorId],
  );

/** issue_created_with_phil on TEAM, by an actor of our choosing. */
const createdBy = (team: string, actor: { id: string; type: string }) => ({
  ...issueCreatedWithPhil,
  actor: { ...issueCreatedWithPhil.actor, ...actor },
  data: { ...issueCreatedWithPhil.data, teamId: team, projectId: null, creatorId: actor.id },
});

describe("webhook routes", () => {
  test("webhooks don't require Access but do require a valid signature (401 on bad signature)", async () => {
    const repo = uniqueRepo();
    const bad = await github("issues", labeledOn(repo), { signature: `sha256=${await hmac("other", GITHUB_SECRET)}` });
    expect(bad.status).toBe(401);
    expect(await bad.json()).toEqual({ error: "unauthorized" });
    expect((await github("issues", labeledOn(repo), { signature: null })).status).toBe(401);
    const wrongKey = await github("issues", labeledOn(repo), { signature: `sha256=${await hmac(JSON.stringify(labeledOn(repo)), "guess")}` });
    expect(wrongKey.status).toBe(401);

    const badLinear = await linear(commentPlain, { signature: await hmac("other", LINEAR_SECRET) });
    expect(badLinear.status).toBe(401);
    expect(await badLinear.json()).toEqual({ error: "unauthorized" });
    // None of these were logged or routed.
    expect(await unroutedFor(repo)).toEqual([]);

    // Signed correctly, with no Access token at all: accepted.
    expect((await github("issues", labeledOn(repo))).status).toBe(202);
  });

  test("a webhook for an unregistered source is 202 and logged, no item", async () => {
    const repo = uniqueRepo();
    const res = await github("issues", labeledOn(repo));
    expect(res.status).toBe(202);
    const rows = await unroutedFor(repo);
    expect(rows).toHaveLength(1);
    expect(rows[0].item_id).toBeNull();
    expect(JSON.parse(rows[0].detail_json)).toEqual({ source: { kind: "github", ref: repo } });
    const items = await db.all("SELECT id FROM items WHERE external_key = ?", [`${repo}#42`]);
    expect(items).toEqual([]);
  });

  test("a webhook for a registered source reaches that project's ProjectAgent", async () => {
    const project = await seedProject("github", uniqueRepo());
    const other = await seedProject("github", uniqueRepo());
    const delivery = crypto.randomUUID();
    expect((await github("issues", labeledOn(project.sourceRef), { delivery })).status).toBe(202);

    const items = await eventually(() => listItems(db, project.id), (found) => found.length === 1);
    expect(items[0]).toMatchObject({ externalId: "42", state: "checking" });
    expect(await delivered(delivery)).toEqual({ source: "github" });
    expect(await listItems(db, other.id)).toEqual([]);
    // The agent armed its coalescing alarm.
    const stub = env.PROJECT_AGENT.getByName(project.id);
    expect(await runInDurableObject(stub, (_agent: ProjectAgent, state) => state.storage.getAlarm())).toEqual(expect.any(Number));
  });

  test("GitHub owner/repo matches whatever its case: a project registered as Acme/Widgets gets acme/widgets events", async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const project = await seedProject("github", `Acme/Widgets-${suffix}`);
    expect((await github("issues", labeledOn(`acme/widgets-${suffix}`))).status).toBe(202);
    const items = await eventually(() => listItems(db, project.id), (found) => found.length === 1);
    expect(items[0]).toMatchObject({ externalId: "42", state: "checking" });
    expect(await unroutedFor(`acme/widgets-${suffix}`)).toEqual([]);

    // And the other way round: a lowercase registration gets a mixed-case delivery.
    const lower = await seedProject("github", `acme/gadgets-${suffix}`);
    expect((await github("issues", labeledOn(`ACME/Gadgets-${suffix}`))).status).toBe(202);
    await eventually(() => listItems(db, lower.id), (found) => found.length === 1);
  });

  test("webhooks return 202 before triage finishes", async () => {
    const project = await seedProject("github", uniqueRepo());
    const stub = env.PROJECT_AGENT.getByName(project.id);
    // The agent's database waits on a gate, so its handling can't finish until the test opens it.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const real = d1Sql(env.DB);
    const gated: SqlDb = {
      all: async (sql, params) => (await gate, real.all(sql, params)),
      first: async (sql, params) => (await gate, real.first(sql, params)),
      run: async (sql, params) => (await gate, real.run(sql, params)),
      batch: async (statements) => (await gate, real.batch(statements)),
    };
    await runInDurableObject(stub, (agent: ProjectAgent) => {
      agent.hooks = { db: gated };
    });

    const res = await github("issues", labeledOn(project.sourceRef));
    expect(res.status).toBe(202);
    expect(await listItems(db, project.id)).toEqual([]);

    open();
    const items = await eventually(() => listItems(db, project.id), (found) => found.length === 1);
    expect(items[0].state).toBe("checking");
  });

  test("an event the parser ignores is 202, with nothing logged or routed", async () => {
    const repo = uniqueRepo();
    const delivery = crypto.randomUUID();
    const pr = { ...pullRequestOpened, repository: { ...pullRequestOpened.repository, full_name: repo } };
    const res = await github("pull_request", pr, { delivery });
    expect(res.status).toBe(202);
    expect(await unroutedFor(repo)).toEqual([]);
    expect(await delivered(delivery)).toBeNull();
  });

  describe("pull requests", () => {
    // A project building into `repo` (its source is whatever we say), with one run that opened PR `prNumber`.
    async function projectWithPr(sourceKind: SourceKind, sourceRef: string, repo: string, prNumber: number) {
      const project = await createProject(db, {
        name: "Hooked",
        sourceKind,
        sourceRef,
        repo,
        status: "active",
        specMd: "",
        contextMd: "",
        policyMd: "",
        settings: {},
      });
      const { item } = await upsertItem(db, project.id, {
        kind: sourceKind,
        externalId: crypto.randomUUID(),
        externalKey: "ENG-1",
        externalUrl: "https://example.test/ENG-1",
        title: "A ticket",
      });
      const run = await createRun(db, item, { attempt: 1, budgetUsd: 4, branch: "phil/a" });
      await updateRun(db, run.id, { prNumber, prUrl: `https://github.com/${repo}/pull/${prNumber}`, prState: "open" });
      return { project, run };
    }

    const closedPr = (repo: string, prNumber: number, merged = true) => ({
      ...pullRequestClosedMerged,
      number: prNumber,
      pull_request: { ...pullRequestClosedMerged.pull_request, number: prNumber, merged },
      repository: { ...pullRequestClosedMerged.repository, full_name: repo },
    });

    test("a pull_request webhook is routed to the project whose run has that PR in that repo, also for a Linear project", async () => {
      const repo = uniqueRepo();
      const gh = await projectWithPr("github", repo, repo, 77);
      const lin = await projectWithPr("linear", crypto.randomUUID(), repo.toUpperCase(), 77);
      const wrongNumber = await projectWithPr("github", uniqueRepo(), repo, 78);
      const otherRepo = await projectWithPr("github", uniqueRepo(), uniqueRepo(), 77);
      const delivery = crypto.randomUUID();

      expect((await github("pull_request", closedPr(repo, 77), { delivery })).status).toBe(202);

      for (const hit of [gh, lin]) {
        const run = await eventually(() => getRun(db, hit.run.id), (r) => r?.prState === "merged");
        expect(run?.prState).toBe("merged");
        expect(await delivered(`${delivery}:${hit.project.id}`)).toEqual({ source: "github" });
      }
      // The bare GitHub delivery id isn't recorded by the route: each project's agent dedups on its own key.
      expect(await delivered(delivery)).toBeNull();
      for (const miss of [wrongNumber, otherRepo]) {
        expect((await getRun(db, miss.run.id))?.prState).toBe("open");
        expect(await delivered(`${delivery}:${miss.project.id}`)).toBeNull();
      }
    });

    test("a project with two runs on one PR is handed the event once", async () => {
      const repo = uniqueRepo();
      const { project, run } = await projectWithPr("github", repo, repo, 90);
      const [item] = await listItems(db, project.id);
      const retry = await createRun(db, item, { attempt: 2, budgetUsd: 4, branch: "phil/a" });
      await updateRun(db, retry.id, { prNumber: 90 });
      const delivery = crypto.randomUUID();
      expect((await github("pull_request", closedPr(repo, 90), { delivery })).status).toBe(202);
      await eventually(() => getRun(db, run.id), (r) => r?.prState === "merged");
      // One delivery row for the project, however many runs share the PR.
      const rows = await db.all("SELECT delivery_id FROM deliveries WHERE delivery_id LIKE ?", [`${delivery}:%`]);
      expect(rows).toHaveLength(1);
    });

    test("a pull_request for a PR no run has is accepted and dropped", async () => {
      const repo = uniqueRepo();
      const delivery = crypto.randomUUID();
      expect((await github("pull_request", closedPr(repo, 5), { delivery })).status).toBe(202);
      expect(await unroutedFor(repo)).toEqual([]);
      expect(await delivered(delivery)).toBeNull();
    });
  });

  test("a Linear comment is routed through the resolver to the project covering the issue's team", async () => {
    const team = crypto.randomUUID();
    const project = await seedProject("linear", team);
    const { seen } = mockLinear({ team: { id: team }, project: null });
    const delivery = crypto.randomUUID();

    expect((await linear(commentPlain, { delivery })).status).toBe(202);
    expect(await eventually(() => delivered(delivery), (row) => row !== null)).toEqual({ source: "linear" });

    const lookup = seen.find((r) => r.url === "https://api.linear.app/graphql");
    expect(lookup?.headers.get("Authorization")).toBe(`Bearer ${LINEAR_TOKEN}`);
    const sent = JSON.parse(lookup!.body) as { query: string; variables: Record<string, unknown> };
    expect(sent.variables).toEqual({ id: ISSUE });
    expect(sent.query).not.toContain(ISSUE);
    expect(await unroutedFor(team)).toEqual([]);
    expect(project.sourceKind).toBe("linear");
  });

  test("a Linear Issue created with the phil label enters triage; one Phil created is ignored", async () => {
    const team = crypto.randomUUID();
    const project = await seedProject("linear", team);
    // No routing lookup (the Issue payload carries its team); the person's user lookup answers as a member.
    mockLinear(null);
    const created = (actorId: string) => ({
      ...issueCreatedWithPhil,
      actor: { ...issueCreatedWithPhil.actor, id: actorId },
      data: { ...issueCreatedWithPhil.data, teamId: team, projectId: null, creatorId: actorId },
    });

    // Phil's own createTicket (from chat): the loop guard drops it, though the delivery is recorded.
    const philDelivery = crypto.randomUUID();
    const appUser = (env as unknown as { LINEAR_APP_USER_ID: string }).LINEAR_APP_USER_ID;
    expect((await linear(created(appUser), { delivery: philDelivery })).status).toBe(202);
    await eventually(() => delivered(philDelivery), (row) => row !== null);
    expect(await listItems(db, project.id)).toEqual([]);

    // A person creates one with the label: a new item at `checking`.
    expect((await linear(created(issueCreatedWithPhil.actor.id))).status).toBe(202);
    const items = await eventually(() => listItems(db, project.id), (found) => found.length === 1);
    expect(items[0]).toMatchObject({ externalId: ISSUE, externalKey: "ENG-123", state: "checking" });
  });

  test("a Linear comment in a covered Linear project routes to that project, not its team's", async () => {
    const team = crypto.randomUUID();
    const linearProject = crypto.randomUUID();
    const teamProject = await seedProject("linear", crypto.randomUUID());
    const covered = await seedProject("linear", linearProject, team);
    mockLinear({ team: { id: team }, project: { id: linearProject } });
    const delivery = crypto.randomUUID();

    expect((await linear(commentPlain, { delivery })).status).toBe(202);
    await eventually(() => delivered(delivery), (row) => row !== null);
    const stub = env.PROJECT_AGENT.getByName(covered.id);
    expect(await runInDurableObject(stub, (_agent: ProjectAgent, state) => state.storage.get("projectId"))).toBe(covered.id);
    expect(teamProject.id).not.toBe(covered.id);
  });

  test("a Linear comment on an issue no project covers is logged as unrouted", async () => {
    const team = crypto.randomUUID();
    mockLinear({ team: { id: team }, project: null });
    expect((await linear(commentPlain)).status).toBe(202);
    const rows = await unroutedFor(team);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].detail_json)).toEqual({ source: { kind: "linear", ref: team, parentRef: team } });
  });

  test("a Linear comment on an issue Linear can't find is ignored (202)", async () => {
    mockLinear(null);
    const before = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM item_events WHERE kind = 'unrouted'", []);
    expect((await linear(commentPlain)).status).toBe(202);
    const after = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM item_events WHERE kind = 'unrouted'", []);
    expect(after?.n).toBe(before?.n);
  });

  test("a Linear guest's @phil mention is untrusted: logged as untrusted_mention, no reply, item unchanged", async () => {
    const team = crypto.randomUUID();
    const project = await seedProject("linear", team);
    const { item } = await upsertItem(db, project.id, {
      kind: "linear",
      externalId: ISSUE,
      externalKey: "ENG-123",
      externalUrl: "https://linear.app/acme/issue/ENG-123",
      title: "Crash on empty input",
    });
    await setItem(db, item.id, { state: "waiting", path: "quick", openQuestions: ["Which input crashes?"] });
    const before = await getItem(db, item.id);
    const guest = crypto.randomUUID();
    const { seen } = mockLinear({ team: { id: team }, project: null }, { guest: true, active: true, app: false });
    const payload = { ...commentMention, actor: { ...commentMention.actor, id: guest }, data: { ...commentMention.data, userId: guest } };

    expect((await linear(payload)).status).toBe(202);
    const events = await eventually(() => listEvents(db, item.id), (found) => found.length > 0);
    expect(events.map((e) => [e.kind, e.detail])).toEqual([["untrusted_mention", { actorId: guest }]]);
    expect(await getItem(db, item.id)).toEqual(before);
    expect(seen.some((r) => r.body.includes("commentCreate"))).toBe(false);
    // The lookup carried the actor's ID as a GraphQL variable, never in the query text.
    const lookups = userLookups(seen);
    expect(lookups).toHaveLength(1);
    expect(lookups[0].variables).toEqual({ id: guest });
    expect(lookups[0].query).not.toContain(guest);
  });

  test("a Linear mention by the app's handle (LINEAR_APP_HANDLE) is parsed as a mention", async () => {
    const team = crypto.randomUUID();
    const project = await seedProject("linear", team);
    const { item } = await upsertItem(db, project.id, {
      kind: "linear",
      externalId: ISSUE,
      externalKey: "ENG-123",
      externalUrl: "https://linear.app/acme/issue/ENG-123",
      title: "Crash on empty input",
    });
    const guest = crypto.randomUUID();
    mockLinear({ team: { id: team }, project: null }, { guest: true, active: true, app: false });
    // Linear writes an app mention as its display name; a guest's mention is the cheapest observable
    // proof that it parsed as a mention (an ordinary comment from a guest leaves no event).
    const payload = {
      ...commentMention,
      actor: { ...commentMention.actor, id: guest },
      data: { ...commentMention.data, userId: guest, body: "@philtestapp can you take a look?" },
    };

    expect((await linear(payload)).status).toBe(202);
    const events = await eventually(() => listEvents(db, item.id), (found) => found.length > 0);
    expect(events.map((e) => e.kind)).toEqual(["untrusted_mention"]);
  });

  test("a Linear integration's event is untrusted, with no user lookup", async () => {
    const team = crypto.randomUUID();
    const project = await seedProject("linear", team);
    const integration = crypto.randomUUID();
    const { seen } = mockLinear(null);

    expect((await linear(createdBy(team, { id: integration, type: "Integration" }))).status).toBe(202);
    const rows = await eventually(() => eventsByActor("untrusted_event", integration), (found) => found.length > 0);
    expect(rows.map((r) => JSON.parse(r.detail_json))).toEqual([{ kind: "labeled", actorId: integration }]);
    expect(await listItems(db, project.id)).toEqual([]);
    expect(userLookups(seen)).toEqual([]);
  });

  test("a Linear actor whose user lookup fails (500) is untrusted", async () => {
    const team = crypto.randomUUID();
    const project = await seedProject("linear", team);
    const person = crypto.randomUUID();
    const { seen } = mockLinear(null, "error");

    expect((await linear(createdBy(team, { id: person, type: "user" }))).status).toBe(202);
    const rows = await eventually(() => eventsByActor("untrusted_event", person), (found) => found.length > 0);
    expect(rows.map((r) => JSON.parse(r.detail_json))).toEqual([{ kind: "labeled", actorId: person }]);
    expect(await listItems(db, project.id)).toEqual([]);
    expect(userLookups(seen)).toHaveLength(1);
  });

  test("a second Linear event from the same actor within the cache window makes no second user lookup", async () => {
    const team = crypto.randomUUID();
    const project = await seedProject("linear", team);
    const person = crypto.randomUUID();
    const { seen } = mockLinear(null);

    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    expect((await linear(createdBy(team, { id: person, type: "user" }), { delivery: first })).status).toBe(202);
    expect((await linear(createdBy(team, { id: person, type: "user" }), { delivery: second })).status).toBe(202);
    await eventually(() => delivered(second), (row) => row !== null);
    // Trusted: the member's labelled issue became an item.
    await eventually(() => listItems(db, project.id), (found) => found.length === 1);
    expect(userLookups(seen)).toHaveLength(1);
  });

  test("a GitHub delivery without a delivery id is 400, and nothing is routed or recorded", async () => {
    const project = await seedProject("github", uniqueRepo());
    const empty = await github("issues", labeledOn(project.sourceRef), { delivery: "" });
    expect(empty.status).toBe(400);
    expect(Object.keys((await empty.json()) as object)).toEqual(["error"]);

    const body = JSON.stringify(labeledOn(project.sourceRef));
    const missing = await SELF.fetch("https://factory.test/webhooks/github", {
      method: "POST",
      headers: { "X-GitHub-Event": "issues", "X-Hub-Signature-256": `sha256=${await hmac(body, GITHUB_SECRET)}` },
      body,
    });
    expect(missing.status).toBe(400);
    expect(await delivered("")).toBeNull();
    expect(await listItems(db, project.id)).toEqual([]);
  });

  test("only POST, and only the known sources", async () => {
    expect((await SELF.fetch("https://factory.test/webhooks/github")).status).toBe(405);
    expect((await SELF.fetch("https://factory.test/webhooks/trello", { method: "POST", body: "{}" })).status).toBe(404);
  });
});
