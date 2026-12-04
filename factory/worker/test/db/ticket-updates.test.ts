import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { createProject, createRun, findRunsByPr, openPrRuns, updateRun, upsertItem, type Item } from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";
import {
  dueUpdates,
  enqueueStatements,
  enqueueTicketUpdates,
  markDelivered,
  markFailed,
  markRetry,
  nextDueAt,
  retryFailedUpdates,
  supersedePending,
  syncStateOf,
  syncStates,
  type NewUpdate,
} from "../../src/db/ticket-updates";

const db = d1Sql(env.DB);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

// Idempotency keys are unique across the whole table and these tests reuse short ones.
beforeEach(async () => {
  await db.run("DELETE FROM ticket_updates", []);
});

// A project of its own per test, so tests don't see each other's rows.
async function project(repo = `acme/${crypto.randomUUID().slice(0, 8)}`) {
  return createProject(db, {
    name: "p",
    sourceKind: "github",
    sourceRef: repo,
    repo,
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: {},
  });
}

async function item(projectId: string, externalId: string): Promise<Item> {
  const { item: made } = await upsertItem(db, projectId, {
    kind: "github",
    externalId,
    externalKey: `#${externalId}`,
    externalUrl: `https://github.com/acme/app/issues/${externalId}`,
    title: "A ticket",
  });
  return made;
}

const status = (key: string, step: "building" | "pr_opened" | "pr_merged" = "building"): NewUpdate => ({ key, kind: "status", step });
const comment = (key: string, body = "hi"): NewUpdate => ({ key, kind: "comment", body });

async function rows(itemId: string) {
  return db.all<{ idempotency_key: string; seq: number; status: string; attempts: number; next_attempt_at: number }>(
    "SELECT idempotency_key, seq, status, attempts, next_attempt_at FROM ticket_updates WHERE item_id = ? ORDER BY seq",
    [itemId],
  );
}

test("updates for one ticket get seq 1, 2, 3; another ticket starts at 1", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  const b = await item(p.id, "2");
  await enqueueTicketUpdates(db, a, [comment("a1"), { key: "a2", kind: "add_label", label: "phil-building" }], 100);
  await enqueueTicketUpdates(db, a, [comment("a3")], 101);
  await enqueueTicketUpdates(db, b, [comment("b1")], 102);

  expect((await rows(a.id)).map((r) => [r.idempotency_key, r.seq])).toEqual([["a1", 1], ["a2", 2], ["a3", 3]]);
  expect((await rows(b.id)).map((r) => [r.idempotency_key, r.seq])).toEqual([["b1", 1]]);
  const first = await dueUpdates(db, p.id, 1000, 10);
  expect(first.find((u) => u.itemId === a.id)).toMatchObject({
    key: "a1",
    kind: "comment",
    body: "hi",
    projectId: p.id,
    ticketId: "1",
    seq: 1,
    status: "pending",
    attempts: 0,
    nextAttemptAt: 100,
    lastError: null,
    createdAt: 100,
    deliveredAt: null,
  });
});

test("enqueueing the same key twice adds one row", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  await enqueueTicketUpdates(db, a, [comment("same", "first")], 100);
  await enqueueTicketUpdates(db, a, [comment("same", "second"), comment("other")], 200);

  const all = await rows(a.id);
  expect(all.map((r) => [r.idempotency_key, r.seq])).toEqual([["same", 1], ["other", 2]]);
  const [head] = await dueUpdates(db, p.id, 1000, 10);
  expect(head).toMatchObject({ key: "same", body: "first" });
});

test("a newer status supersedes older pending and failed status rows of the ticket, not comments or labels", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  const other = await item(p.id, "2");
  await enqueueTicketUpdates(db, a, [status("s1", "building"), comment("c1"), { key: "l1", kind: "add_label", label: "x" }, status("s2", "pr_opened")], 100);
  await enqueueTicketUpdates(db, other, [status("o1")], 100);
  await markFailed(db, (await dueIdByKey("s1")), { attempts: 27, error: "boom" });
  await enqueueTicketUpdates(db, a, [status("s3", "pr_merged")], 101);

  expect((await rows(a.id)).map((r) => [r.idempotency_key, r.status])).toEqual([
    ["s1", "superseded"],
    ["c1", "pending"],
    ["l1", "pending"],
    ["s2", "superseded"],
    ["s3", "pending"],
  ]);
  expect((await rows(other.id)).map((r) => r.status)).toEqual(["pending"]);
});

async function dueIdByKey(key: string): Promise<string> {
  const row = await db.first<{ id: string }>("SELECT id FROM ticket_updates WHERE idempotency_key = ?", [key]);
  return (row as { id: string }).id;
}

test("replaying an older status key does not supersede a newer one", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  await enqueueTicketUpdates(db, a, [status("s1", "building"), status("s2", "pr_opened")], 100);
  expect((await rows(a.id)).map((r) => [r.idempotency_key, r.status])).toEqual([["s1", "superseded"], ["s2", "pending"]]);

  await enqueueTicketUpdates(db, a, [status("s1", "building")], 200);
  expect((await rows(a.id)).map((r) => [r.idempotency_key, r.status])).toEqual([["s1", "superseded"], ["s2", "pending"]]);
});

test("dueUpdates returns only each ticket's first pending row, and none while that row waits for next_attempt_at", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  const b = await item(p.id, "2");
  await enqueueTicketUpdates(db, a, [comment("a1"), comment("a2")], 100);
  await enqueueTicketUpdates(db, b, [comment("b1"), comment("b2")], 100);

  const due = await dueUpdates(db, p.id, 100, 10);
  expect(due.map((u) => u.key).sort()).toEqual(["a1", "b1"]);
  expect((await dueUpdates(db, p.id, 100, 1)).length).toBe(1);

  await markRetry(db, due.find((u) => u.key === "a1")!.id, { attempts: 1, nextAttemptAt: 500, error: "later" });
  expect((await dueUpdates(db, p.id, 499, 10)).map((u) => u.key)).toEqual(["b1"]);
  expect((await dueUpdates(db, p.id, 500, 10)).map((u) => u.key).sort()).toEqual(["a1", "b1"]);
  expect(await rows(a.id)).toMatchObject([{ attempts: 1, next_attempt_at: 500 }, {}]);

  await markDelivered(db, due.find((u) => u.key === "b1")!.id, 600);
  expect((await dueUpdates(db, p.id, 600, 10)).map((u) => u.key).sort()).toEqual(["a1", "b2"]);
  const delivered = await db.first<{ status: string; delivered_at: number }>("SELECT status, delivered_at FROM ticket_updates WHERE idempotency_key = 'b1'", []);
  expect(delivered).toEqual({ status: "delivered", delivered_at: 600 });
});

test("a failed row is skipped: the ticket's next pending row is due", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  await enqueueTicketUpdates(db, a, [comment("a1"), comment("a2")], 100);
  await markFailed(db, await dueIdByKey("a1"), { attempts: 27, error: "gone" });

  expect((await dueUpdates(db, p.id, 100, 10)).map((u) => u.key)).toEqual(["a2"]);
  expect(await nextDueAt(db, p.id)).toBe(100);
});

test("nextDueAt looks at each ticket's first pending row only, and is null with nothing pending", async () => {
  const p = await project();
  expect(await nextDueAt(db, p.id)).toBeNull();
  const a = await item(p.id, "1");
  await enqueueTicketUpdates(db, a, [comment("a1")], 100);
  await enqueueTicketUpdates(db, a, [comment("a2")], 150);
  await markRetry(db, await dueIdByKey("a1"), { attempts: 1, nextAttemptAt: 900, error: "later" });
  expect(await nextDueAt(db, p.id)).toBe(900);
  await markDelivered(db, await dueIdByKey("a1"), 901);
  await markDelivered(db, await dueIdByKey("a2"), 901);
  expect(await nextDueAt(db, p.id)).toBeNull();
});

test("markFailed reports firstFailure only for the item's first failed row", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  const b = await item(p.id, "2");
  await enqueueTicketUpdates(db, a, [comment("a1"), comment("a2")], 100);
  await enqueueTicketUpdates(db, b, [comment("b1")], 100);

  expect(await markFailed(db, await dueIdByKey("a1"), { attempts: 27, error: "x" })).toEqual({ firstFailure: true });
  expect(await markFailed(db, await dueIdByKey("a2"), { attempts: 27, error: "y" })).toEqual({ firstFailure: false });
  expect(await markFailed(db, await dueIdByKey("b1"), { attempts: 1, error: "z" })).toEqual({ firstFailure: true });
  const failed = await db.first<{ status: string; attempts: number; last_error: string }>("SELECT status, attempts, last_error FROM ticket_updates WHERE idempotency_key = 'a1'", []);
  expect(failed).toEqual({ status: "failed", attempts: 27, last_error: "x" });
});

test("retryFailedUpdates makes failed rows pending, attempts 0, due now", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  const b = await item(p.id, "2");
  await enqueueTicketUpdates(db, a, [comment("a1"), comment("a2"), comment("a3")], 100);
  await enqueueTicketUpdates(db, b, [comment("b1")], 100);
  await markFailed(db, await dueIdByKey("a1"), { attempts: 27, error: "x" });
  await markFailed(db, await dueIdByKey("a2"), { attempts: 3, error: "y" });
  await markFailed(db, await dueIdByKey("b1"), { attempts: 3, error: "z" });

  expect(await retryFailedUpdates(db, a.id, 5000)).toBe(2);
  expect(await rows(a.id)).toEqual([
    { idempotency_key: "a1", seq: 1, status: "pending", attempts: 0, next_attempt_at: 5000 },
    { idempotency_key: "a2", seq: 2, status: "pending", attempts: 0, next_attempt_at: 5000 },
    { idempotency_key: "a3", seq: 3, status: "pending", attempts: 0, next_attempt_at: 100 },
  ]);
  expect((await rows(b.id))[0].status).toBe("failed");
  expect(await retryFailedUpdates(db, a.id, 6000)).toBe(0);
});

test("supersedePending drops a ticket's pending rows and nothing else", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  const b = await item(p.id, "2");
  await enqueueTicketUpdates(db, a, [comment("a1"), comment("a2"), comment("a3")], 100);
  await enqueueTicketUpdates(db, b, [comment("b1")], 100);
  await markDelivered(db, await dueIdByKey("a1"), 200);
  await markFailed(db, await dueIdByKey("a2"), { attempts: 27, error: "x" });
  await supersedePending(db, p.id, "1");

  expect((await rows(a.id)).map((r) => r.status)).toEqual(["delivered", "failed", "superseded"]);
  expect((await rows(b.id)).map((r) => r.status)).toEqual(["pending"]);
});

test("syncStateOf: failed beats retrying beats in_sync; an untried pending row is in_sync", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  const b = await item(p.id, "2");
  const c = await item(p.id, "3");
  const d = await item(p.id, "4");
  await enqueueTicketUpdates(db, a, [comment("a1"), comment("a2")], 100);
  await enqueueTicketUpdates(db, b, [comment("b1")], 100);
  await enqueueTicketUpdates(db, c, [comment("c1")], 100);

  expect(await syncStateOf(db, a.id)).toBe("in_sync");
  expect(await syncStateOf(db, d.id)).toBe("in_sync");

  await markRetry(db, await dueIdByKey("a1"), { attempts: 2, nextAttemptAt: 900, error: "later" });
  await markRetry(db, await dueIdByKey("b1"), { attempts: 1, nextAttemptAt: 900, error: "later" });
  expect(await syncStateOf(db, a.id)).toBe("retrying");

  await markFailed(db, await dueIdByKey("a2"), { attempts: 27, error: "x" });
  expect(await syncStateOf(db, a.id)).toBe("failed");
  await markDelivered(db, await dueIdByKey("c1"), 200);
  expect(await syncStateOf(db, c.id)).toBe("in_sync");

  const states = await syncStates(db, p.id);
  expect(states.get(a.id)).toBe("failed");
  expect(states.get(b.id)).toBe("retrying");
  expect(states.get(c.id)).toBe("in_sync");
  expect(states.get(d.id)).toBe("in_sync");
});

test("enqueueStatements gives one insert per update, plus a supersede after each status", async () => {
  const p = await project();
  const a = await item(p.id, "1");
  const statements = enqueueStatements(a, [comment("c"), status("s")], 100);
  expect(statements.length).toBe(3);
  expect(statements[0].sql).toMatch(/INSERT OR IGNORE INTO ticket_updates/);
  expect(statements[2].sql).toMatch(/superseded/);
});

test("findRunsByPr matches the project repo case-insensitively; openPrRuns skips merged and closed", async () => {
  const p = await project("Acme/Case-Repo");
  const other = await project();
  const a = await item(p.id, "1");
  const b = await item(p.id, "2");
  const c = await item(p.id, "3");
  const o = await item(other.id, "1");

  const open = await createRun(db, a, { attempt: 1, budgetUsd: 4, branch: "phil/a" });
  await updateRun(db, open.id, { prNumber: 11, prUrl: "https://github.com/acme/case-repo/pull/11", prState: "open" });
  const merged = await createRun(db, b, { attempt: 1, budgetUsd: 4, branch: "phil/b" });
  await updateRun(db, merged.id, { prNumber: 12, prState: "merged", prClosedAt: 50 });
  const closed = await createRun(db, c, { attempt: 1, budgetUsd: 4, branch: "phil/c" });
  await updateRun(db, closed.id, { prNumber: 13, prState: "closed", prClosedAt: 60 });
  // A retry of the first item that pushed to the same PR: one run per PR number comes back.
  const retry = await createRun(db, a, { attempt: 2, budgetUsd: 4, branch: "phil/a" });
  await updateRun(db, retry.id, { prNumber: 11 });
  const unrelated = await createRun(db, o, { attempt: 1, budgetUsd: 4, branch: "phil/o" });
  await updateRun(db, unrelated.id, { prNumber: 11, prState: "open" });
  const noPr = await createRun(db, a, { attempt: 3, budgetUsd: 4, branch: "phil/a3" });

  expect((await findRunsByPr(db, "acme/CASE-repo", 11)).map((r) => r.id)).toEqual([open.id, retry.id]);
  expect((await findRunsByPr(db, "acme/case-repo", 12)).map((r) => [r.id, r.prState, r.prClosedAt])).toEqual([[merged.id, "merged", 50]]);
  expect(await findRunsByPr(db, "acme/case-repo", 99)).toEqual([]);

  const openRuns = await openPrRuns(db, p.id);
  expect(openRuns.map((r) => r.id)).toEqual([retry.id]);
  expect(openRuns.some((r) => r.id === noPr.id)).toBe(false);
  expect((await openPrRuns(db, other.id)).map((r) => r.id)).toEqual([unrelated.id]);
});
