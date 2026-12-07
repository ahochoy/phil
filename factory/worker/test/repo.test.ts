import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, test } from "vitest";
import { d1Sql } from "../src/db/sql";
import {
  SourceOverlapError,
  activeRun,
  appendEvent,
  appendRunEvent,
  attentionFrom,
  buildBudget,
  claimAttachments,
  createChat,
  createProject,
  createRun,
  deleteAttachment,
  findProjectBySource,
  getAttachment,
  getChat,
  getItem,
  getProject,
  getRun,
  insertAttachment,
  latestRun,
  listEvents,
  listModelCalls,
  listRunEvents,
  listRuns,
  nextQueuedItem,
  philCommentIds,
  recordDelivery,
  recordModelCall,
  registryHosts,
  setChat,
  setItem,
  staleUnsentAttachments,
  updateProject,
  updateRun,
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
    icon: "pebble",
    description: "",
    links: [],
    archivedAt: null,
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

test("createRun and appendRunEvent set last activity", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/runs", repo: "acme/runs" }));
  const { item } = await upsertItem(db, project.id, ticket("20"));
  const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: "phil/#20" });
  expect(run).toMatchObject({
    itemId: item.id, projectId: project.id, attempt: 1, status: "queued", stage: "setup", round: 0, branch: "phil/#20",
    prNumber: null, prUrl: null, draft: false, budgetUsd: 5, spentUsd: 0, question: null, questionKind: null, nudges: [],
    startedAt: null, endedAt: null, lastActivityAt: null, stageTimes: {}, outcome: null, branchPushed: false,
  });

  await appendRunEvent(db, run, "stage", "Planning");
  await appendRunEvent(db, run, "stage", "Building");
  const events = await listRunEvents(db, run.id);
  expect(events.map((e) => [e.kind, e.text, e.runId, e.itemId])).toEqual([
    ["stage", "Planning", run.id, item.id],
    ["stage", "Building", run.id, item.id],
  ]);
  expect((await getRun(db, run.id))?.lastActivityAt).toBe(events[1]?.at);
  expect(await listRunEvents(db, run.id, events[0]?.id)).toEqual([events[1]]);
});

test("a feed line over 2,000 characters is cut, with an ellipsis", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/feedcap", repo: "acme/feedcap" }));
  const { item } = await upsertItem(db, project.id, ticket("21"));
  const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: null });

  await appendRunEvent(db, run, "agent", "x".repeat(2_000));
  await appendRunEvent(db, run, "agent", `${"y".repeat(1_999)}😀tail`);
  const [exact, long] = await listRunEvents(db, run.id);
  expect(exact.text).toBe("x".repeat(2_000));
  expect(long.text).toBe(`${"y".repeat(1_999)}…`);
  expect([...long.text].length).toBe(2_000);
});

test("updateRun patches whitelisted fields, latestRun, activeRun and listRuns read them back", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/runs2", repo: "acme/runs2" }));
  const { item } = await upsertItem(db, project.id, ticket("21"));
  const first = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: "phil/#21" });
  expect(await activeRun(db, project.id)).toBeNull();
  await updateRun(db, first.id, { status: "running", startedAt: 1, nudges: ["use pnpm"], stageTimes: { setup: { start: 1 } }, draft: true, branchPushed: true });
  expect(await getRun(db, first.id)).toMatchObject({ status: "running", startedAt: 1, nudges: ["use pnpm"], stageTimes: { setup: { start: 1 } }, draft: true, branchPushed: true });
  expect((await activeRun(db, project.id))?.id).toBe(first.id);
  await expect(updateRun(db, first.id, { itemId: "x" })).rejects.toThrow();
  await updateRun(db, first.id, { status: "failed" });
  const second = await createRun(db, item, { attempt: 2, budgetUsd: 5, branch: "phil/#21-2" });
  expect((await latestRun(db, item.id))?.id).toBe(second.id);
  expect((await listRuns(db, item.id)).map((r) => r.attempt)).toEqual([1, 2]);
  expect(await activeRun(db, project.id)).toBeNull();
});

test("recordModelCall with runId adds to run spend", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/runspend", repo: "acme/runspend" }));
  const { item } = await upsertItem(db, project.id, ticket("22"));
  const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: "phil/#22" });
  const call = { itemId: item.id, runId: run.id, step: "build" as const, model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.1 };
  await recordModelCall(db, call);
  await recordModelCall(db, call);
  expect((await getRun(db, run.id))?.spentUsd).toBeCloseTo(0.2, 10);
  expect((await getItem(db, item.id))?.costUsd).toBeCloseTo(0.2, 10);
});

test("nextQueuedItem is oldest queued ready item", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/queue", repo: "acme/queue" }));
  expect(await nextQueuedItem(db, project.id)).toBeNull();
  const make = async (id: string, patch: Parameters<typeof setItem>[2]) => {
    const { item } = await upsertItem(db, project.id, ticket(id));
    await setItem(db, item.id, patch);
    return item;
  };
  await make("30", { state: "ready" }); // not queued
  await make("31", { state: "waiting", buildQueuedAt: 1 }); // queued but not ready
  const later = await make("32", { state: "ready", buildQueuedAt: 300 });
  const oldest = await make("33", { state: "ready", buildQueuedAt: 200 });
  expect((await nextQueuedItem(db, project.id))?.id).toBe(oldest.id);
  await setItem(db, oldest.id, { state: "building" });
  expect((await nextQueuedItem(db, project.id))?.id).toBe(later.id);
  expect((await getItem(db, later.id))?.buildQueuedAt).toBe(300);
  expect((await getItem(db, later.id))?.createdAt).toEqual(expect.any(Number));
});

test("registryHosts maps npm and pypi", () => {
  const project = { ...projectInput({ settings: { registries: ["npm", "pypi"] } }), id: "p" };
  expect(registryHosts(project)).toEqual(["registry.npmjs.org", "pypi.org", "files.pythonhosted.org"]);
  expect(registryHosts({ ...project, settings: {} })).toEqual([]);
  expect(buildBudget(project)).toBe(5);
  expect(buildBudget({ ...project, settings: { buildBudgetUsd: 12 } })).toBe(12);
});

test("a pr_open item needs attention (pr_closed) until a Retry follows the close", () => {
  const prOpen = { state: "pr_open" as const, pendingSince: null };
  expect(attentionFrom(prOpen, [])).toBeNull();
  expect(attentionFrom(prOpen, ["pr_closed"])).toBe("pr_closed");
  expect(attentionFrom(prOpen, ["pr_closed", "retry_requested"])).toBeNull();
  // A later PR of the item closed again.
  expect(attentionFrom(prOpen, ["pr_closed", "retry_requested", "pr_closed"])).toBe("pr_closed");
  // Only while the item is pr_open: a retried item is ready, a merged one done.
  expect(attentionFrom({ state: "ready", pendingSince: null }, ["pr_closed"])).toBeNull();
  expect(attentionFrom({ state: "merged", pendingSince: null }, ["pr_closed"])).toBeNull();
});

test("chats can be created, read and updated", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/chat", repo: "acme/chat" }));
  const chat = await createChat(db, project.id);
  expect(chat.itemId).toBeNull();
  await setChat(db, chat.id, { title: "Hello", state: "filed" });
  expect(await getChat(db, chat.id)).toMatchObject({ title: "Hello", state: "filed" });
});

const attachmentInput = (id: string, projectId: string, createdAt = 1000) => ({
  id,
  projectId,
  name: `${id}.txt`,
  kind: "text" as const,
  mime: "text/plain",
  size: 12,
  lines: 3,
  r2Key: `${projectId}/${id}`,
  createdAt,
});

test("claimAttachments claims unsent files of the project and refuses the rest", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/att", repo: "acme/att" }));
  const other = await createProject(db, projectInput({ sourceRef: "acme/att-other", repo: "acme/att-other" }));
  const chat = await createChat(db, project.id);
  const otherChat = await createChat(db, project.id);
  await insertAttachment(db, attachmentInput("att-new", project.id));
  await insertAttachment(db, attachmentInput("att-foreign", other.id));
  await insertAttachment(db, attachmentInput("att-taken", project.id));
  await insertAttachment(db, attachmentInput("att-mine", project.id));
  expect(await getAttachment(db, "att-new")).toEqual({ ...attachmentInput("att-new", project.id), chatId: null, sentAt: null });
  expect(await getAttachment(db, "nope")).toBeNull();

  // One earlier chat took att-taken, and this chat already took att-mine.
  expect((await claimAttachments(db, project.id, otherChat.id, ["att-taken"], 2000)).ok.map((a) => a.id)).toEqual(["att-taken"]);
  expect((await claimAttachments(db, project.id, chat.id, ["att-mine"], 2500)).ok.map((a) => a.id)).toEqual(["att-mine"]);

  const result = await claimAttachments(db, project.id, chat.id, ["att-new", "att-foreign", "att-taken", "att-mine", "missing"], 3000);
  expect(result.ok).toEqual([
    { id: "att-new", name: "att-new.txt", kind: "text", mime: "text/plain", size: 12, lines: 3 },
    { id: "att-mine", name: "att-mine.txt", kind: "text", mime: "text/plain", size: 12, lines: 3 },
  ]);
  expect(result.refused).toEqual(["att-foreign", "att-taken", "missing"]);

  // The claim stamps the chat and the time; a repeat claim keeps the first time.
  expect(await getAttachment(db, "att-new")).toMatchObject({ chatId: chat.id, sentAt: 3000 });
  expect(await getAttachment(db, "att-mine")).toMatchObject({ chatId: chat.id, sentAt: 2500 });
  expect(await getAttachment(db, "att-foreign")).toMatchObject({ chatId: null, sentAt: null });
  expect(await getAttachment(db, "att-taken")).toMatchObject({ chatId: otherChat.id, sentAt: 2000 });
  expect((await claimAttachments(db, project.id, chat.id, [], 4000))).toEqual({ ok: [], refused: [] });
});

test("staleUnsentAttachments returns only the project's unsent files created before the cutoff", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/stale", repo: "acme/stale" }));
  const other = await createProject(db, projectInput({ sourceRef: "acme/stale-other", repo: "acme/stale-other" }));
  const chat = await createChat(db, project.id);
  await insertAttachment(db, attachmentInput("stale-old", project.id, 100));
  await insertAttachment(db, attachmentInput("stale-new", project.id, 900));
  await insertAttachment(db, attachmentInput("stale-sent", project.id, 100));
  await insertAttachment(db, attachmentInput("stale-other", other.id, 100));
  await claimAttachments(db, project.id, chat.id, ["stale-sent"], 150);

  expect((await staleUnsentAttachments(db, project.id, 500)).map((a) => a.id)).toEqual(["stale-old"]);
  expect((await staleUnsentAttachments(db, other.id, 500)).map((a) => a.id)).toEqual(["stale-other"]);
  await deleteAttachment(db, "stale-old");
  expect(await getAttachment(db, "stale-old")).toBeNull();
  expect(await staleUnsentAttachments(db, project.id, 500)).toEqual([]);
});

test("createRun makes a build run unless told it is a revision of a PR", async () => {
  const project = await createProject(db, projectInput({ sourceRef: "acme/rev", repo: "acme/rev" }));
  const { item } = await upsertItem(db, project.id, ticket("30"));
  const build = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: "phil/#30" });
  expect(build).toMatchObject({ kind: "build", prNumber: null, prUrl: null });
  const revision = await createRun(db, item, {
    attempt: 2, budgetUsd: 5, branch: "phil/#30", kind: "revision", prNumber: 12, prUrl: "https://github.com/acme/rev/pull/12",
  });
  expect(revision).toMatchObject({ kind: "revision", prNumber: 12, prUrl: "https://github.com/acme/rev/pull/12" });
  expect((await listRuns(db, item.id)).map((r) => r.kind)).toEqual(["build", "revision"]);
});
