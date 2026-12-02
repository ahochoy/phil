import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, test } from "vitest";
import { d1Sql } from "../src/db/sql";
import {
  SourceOverlapError,
  appendEvent,
  createChat,
  createProject,
  findProjectBySource,
  getChat,
  getItem,
  getProject,
  listEvents,
  listModelCalls,
  philCommentIds,
  recordDelivery,
  recordModelCall,
  setChat,
  setItem,
  updateProject,
  upsertItem,
  type Project,
} from "../src/db/repo";

const db = d1Sql(env.DB);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

function projectInput(overrides: Partial<Omit<Project, "id">> = {}): Omit<Project, "id"> {
  return {
    name: "p",
    sourceKind: "github",
    sourceRef: "acme/app",
    repo: "acme/app",
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: {},
    ...overrides,
  };
}

const ticket = (externalId: string) => ({
  kind: "github" as const,
  externalId,
  externalKey: `#${externalId}`,
  externalUrl: `https://github.com/acme/app/issues/${externalId}`,
  title: "A ticket",
});

test("creating a second project on the same GitHub repo throws SourceOverlapError", async () => {
  await createProject(db, projectInput({ sourceRef: "acme/dup", repo: "acme/dup" }));
  await expect(createProject(db, projectInput({ sourceRef: "acme/dup", repo: "acme/dup" }))).rejects.toBeInstanceOf(
    SourceOverlapError,
  );
});

test("a Linear project inside a team another project covers throws SourceOverlapError", async () => {
  await createProject(db, projectInput({ sourceKind: "linear", sourceRef: "team-a", repo: "acme/a" }));
  await expect(
    createProject(db, projectInput({ sourceKind: "linear", sourceRef: "proj-1", sourceParentRef: "team-a", repo: "acme/b" })),
  ).rejects.toBeInstanceOf(SourceOverlapError);
});

test("a Linear team whose project is covered by another project throws SourceOverlapError", async () => {
  await createProject(
    db,
    projectInput({ sourceKind: "linear", sourceRef: "proj-9", sourceParentRef: "team-z", repo: "acme/z" }),
  );
  await expect(
    createProject(db, projectInput({ sourceKind: "linear", sourceRef: "team-z", repo: "acme/y" })),
  ).rejects.toBeInstanceOf(SourceOverlapError);
});

test("updateProject checks overlap when the source changes, but not against itself", async () => {
  const a = await createProject(db, projectInput({ sourceRef: "acme/upd-a", repo: "acme/upd-a" }));
  await createProject(db, projectInput({ sourceRef: "acme/upd-b", repo: "acme/upd-b" }));
  await expect(updateProject(db, a.id, { sourceRef: "acme/upd-b" })).rejects.toBeInstanceOf(SourceOverlapError);
  const renamed = await updateProject(db, a.id, { name: "renamed", sourceRef: "acme/upd-a", settings: { trace: true } });
  expect(renamed.name).toBe("renamed");
  expect(renamed.settings).toEqual({ trace: true });
});

test("findProjectBySource matches a Linear project, falling back to its team", async () => {
  const team = await createProject(db, projectInput({ sourceKind: "linear", sourceRef: "team-f", repo: "acme/f" }));
  expect((await findProjectBySource(db, "linear", "proj-in-f", "team-f"))?.id).toBe(team.id);
  expect((await findProjectBySource(db, "linear", "team-f"))?.id).toBe(team.id);
  expect(await findProjectBySource(db, "linear", "proj-x", "team-unknown")).toBeNull();
});

test("GitHub sources are stored lowercase and matched whatever their case; Linear refs are left alone", async () => {
  const gh = await createProject(db, projectInput({ sourceRef: "Acme/Case-Repo", repo: "Acme/Case-Repo" }));
  expect(gh).toMatchObject({ sourceRef: "acme/case-repo", repo: "acme/case-repo" });
  expect(await getProject(db, gh.id)).toMatchObject({ sourceRef: "acme/case-repo", repo: "acme/case-repo" });
  expect((await findProjectBySource(db, "github", "acme/case-repo"))?.id).toBe(gh.id);
  expect((await findProjectBySource(db, "github", "ACME/Case-Repo"))?.id).toBe(gh.id);
  // A differently cased copy overlaps.
  await expect(createProject(db, projectInput({ sourceRef: "ACME/CASE-REPO" }))).rejects.toBeInstanceOf(SourceOverlapError);
  // updateProject normalises too.
  expect(await updateProject(db, gh.id, { sourceRef: "Acme/Case-Repo-2", repo: "Acme/Other" })).toMatchObject({
    sourceRef: "acme/case-repo-2",
    repo: "acme/other",
  });

  const team = "ABCDEF00-0000-4000-8000-00000000CAFE";
  const lin = await createProject(db, projectInput({ sourceKind: "linear", sourceRef: team, repo: "acme/lin" }));
  expect(lin.sourceRef).toBe(team);
  expect((await findProjectBySource(db, "linear", team))?.id).toBe(lin.id);
});

test("upsertItem returns the same item for the same ticket", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/items", repo: "acme/items" }));
  const first = await upsertItem(db, project.id, ticket("1"));
  expect(first.created).toBe(true);
  expect(first.item.state).toBe("triaging");
  expect(first.item.threadId).toBe(`item:${first.item.id}`);
  const second = await upsertItem(db, project.id, ticket("1"));
  expect(second.created).toBe(false);
  expect(second.item.id).toBe(first.item.id);

  await setItem(db, first.item.id, { state: "waiting", path: "full", pathReasons: ["big"], openQuestions: ["why?"] });
  const reloaded = await getItem(db, first.item.id);
  expect(reloaded).toMatchObject({ state: "waiting", path: "full", pathReasons: ["big"], openQuestions: ["why?"] });
});

test("recordDelivery is false for a repeated delivery id", async () => {
  expect(await recordDelivery(db, "github", "d-1")).toBe(true);
  expect(await recordDelivery(db, "github", "d-1")).toBe(false);
  expect(await recordDelivery(db, "linear", "d-1")).toBe(true);
});

test("recordModelCall adds cost and tokens to the item", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/cost", repo: "acme/cost" }));
  const { item } = await upsertItem(db, project.id, ticket("2"));
  const call = {
    itemId: item.id,
    step: "triage" as const,
    model: "m",
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    costUsd: 0.001,
  };
  await recordModelCall(db, call);
  await recordModelCall(db, { ...call, costUsd: 0.002 });
  expect((await getItem(db, item.id))?.costUsd).toBeCloseTo(0.003, 10);
  const row = await db.first<{ i: number; o: number; r: number; w: number }>(
    "SELECT input_tokens AS i, output_tokens AS o, cache_read_tokens AS r, cache_write_tokens AS w FROM items WHERE id = ?",
    [item.id],
  );
  expect(row).toEqual({ i: 20, o: 10, r: 4, w: 2 });
});

test("items carry updatedAt, and every setItem and refresh moves it forward", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/updated", repo: "acme/updated" }));
  const { item } = await upsertItem(db, project.id, ticket("6"));
  expect(item.updatedAt).toEqual(expect.any(Number));
  const backdate = () => db.run("UPDATE items SET updated_at = 1 WHERE id = ?", [item.id]);

  for (const patch of [{ state: "waiting" as const }, { pendingSince: 5 }, { pendingSince: null }, { openQuestions: ["q"] }, { costUsd: 1 }]) {
    await backdate();
    await setItem(db, item.id, patch);
    expect((await getItem(db, item.id))?.updatedAt, JSON.stringify(patch)).toBeGreaterThan(1);
  }
  await backdate();
  const { item: refreshed } = await upsertItem(db, project.id, { ...ticket("6"), title: "Renamed" });
  expect(refreshed.updatedAt).toBeGreaterThan(1);
});

test("listModelCalls returns an item's model calls in order, and only that item's", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/calls", repo: "acme/calls" }));
  const { item } = await upsertItem(db, project.id, ticket("4"));
  const { item: other } = await upsertItem(db, project.id, ticket("5"));
  const base = { step: "triage" as const, model: "m", inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, costUsd: 0.001 };
  await recordModelCall(db, { ...base, itemId: item.id, gatewayLogId: "log-1" });
  await recordModelCall(db, { ...base, itemId: other.id });
  await recordModelCall(db, { ...base, itemId: item.id, step: "readiness", model: "big", costUsd: 0.01 });

  const calls = await listModelCalls(db, item.id);
  expect(calls).toEqual([
    { id: expect.any(String), itemId: item.id, chatId: null, step: "triage", model: "m", inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, costUsd: 0.001, gatewayLogId: "log-1", at: expect.any(Number) },
    expect.objectContaining({ step: "readiness", model: "big", costUsd: 0.01, gatewayLogId: null }),
  ]);
  expect(await listModelCalls(db, "missing")).toEqual([]);
});

test("philCommentIds returns ids from comment_posted events", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/comments", repo: "acme/comments" }));
  const { item } = await upsertItem(db, project.id, ticket("3"));
  await appendEvent(db, item.id, "comment_posted", { commentId: "c-1" });
  await appendEvent(db, item.id, "triaged", { path: "quick" });
  await appendEvent(db, item.id, "comment_posted", { commentId: "c-2" });
  expect(await philCommentIds(db, item.id)).toEqual(new Set(["c-1", "c-2"]));
  expect((await listEvents(db, item.id)).map((e) => e.kind)).toEqual(["comment_posted", "triaged", "comment_posted"]);
});

test("chats can be created, read and updated", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/chat", repo: "acme/chat" }));
  const chat = await createChat(db, project.id);
  expect(chat.itemId).toBeNull();
  await setChat(db, chat.id, { title: "Hello", state: "filed" });
  expect(await getChat(db, chat.id)).toMatchObject({ title: "Hello", state: "filed" });
});
