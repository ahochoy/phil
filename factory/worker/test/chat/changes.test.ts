import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, test } from "vitest";
import { applyRows, cancelRows, changesCard, changesThisChat, pendingChanges, proposeChanges, type PickUp } from "../../src/chat/changes";
import type { CodeReader } from "../../src/code/github-code";
import { GithubPermissionError } from "../../src/code/github-prs";
import { createProject, type Project } from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";
import { FakeTicketAdapter, linearTicket } from "../support/fake-ticket-adapter";

const db = d1Sql(env.DB);
let project: Project;

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
  project = await createProject(db, {
    name: "Changes",
    sourceKind: "linear",
    sourceRef: "team-changes",
    repo: "acme/changes",
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: {},
  });
});

const row = (n: number, field: string, to: string) => ({
  kind: "update" as const,
  externalId: `issue-${n}`,
  externalKey: `HHA-${n}`,
  url: `https://linear.app/acme/issue/HHA-${n}`,
  title: `Ticket ${n}`,
  field,
  from: null,
  to,
});

const STALE_MS = 6 * 60_000;
const INTERRUPTED = "Interrupted before it finished; tap Apply to retry";
// Leaves a row as a crash between the claim and the write would: applying, claimed `ago` ms back.
const markApplying = (id: string, ago: number) =>
  db.run("UPDATE chat_changes SET status = 'applying', claimed_at = ? WHERE id = ?", [Date.now() - ago, id]);

const pickUp: PickUp = async () => ({ started: true, state: "triaging" });

test("a second apply skips applied rows and retries failed ones", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1), linearTicket(2)];
  const rows = await proposeChanges(db, chatId, [row(1, "priority", "Urgent"), row(2, "priority", "High")], [{ priority: 1 }, { priority: 2 }]);
  const deps = { db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" as const };

  // The first call succeeds and the second fails.
  const realUpdate = adapter.updateTicket.bind(adapter);
  let calls = 0;
  adapter.updateTicket = async (externalId, changes) => {
    calls++;
    if (calls === 2) throw new Error("ticket system is down");
    return realUpdate(externalId, changes);
  };
  const first = await applyRows(deps, rows);
  expect(first.map((r) => [r.externalKey, r.status, r.error])).toEqual([
    ["HHA-1", "applied", null],
    ["HHA-2", "failed", "ticket system is down"],
  ]);

  const second = await applyRows(deps, rows);
  expect(second.map((r) => [r.externalKey, r.status, r.error])).toEqual([
    ["HHA-1", "applied", null],
    ["HHA-2", "applied", null],
  ]);
  expect(adapter.updates).toEqual([
    { externalId: "issue-1", changes: { priority: 1 } },
    { externalId: "issue-2", changes: { priority: 2 } },
  ]);
});

test("cancelRows cancels only the named rows of this chat that still wait", async () => {
  const chatId = crypto.randomUUID();
  const otherChat = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1), linearTicket(2), linearTicket(3)];
  const [applied] = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  await applyRows({ db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" }, [applied]);
  const [named] = await proposeChanges(db, chatId, [row(2, "priority", "High")], [{ priority: 2 }]);
  // Proposed after the card was shown, so not among the ids.
  await proposeChanges(db, chatId, [row(3, "priority", "Low")], [{ priority: 4 }]);
  const [elsewhere] = await proposeChanges(db, otherChat, [row(1, "priority", "Low")], [{ priority: 4 }]);

  await cancelRows(db, chatId, [applied.id, named.id, elsewhere.id]);
  expect((await changesThisChat(db, chatId)).map((r) => [r.externalKey, r.status])).toEqual([
    ["HHA-1", "applied"],
    ["HHA-2", "cancelled"],
    ["HHA-3", "pending"],
  ]);
  expect((await pendingChanges(db, otherChat)).map((r) => r.id)).toEqual([elsewhere.id]);
});

test("changesCard is pending while anything waits, with the settled rows after the waiting ones", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1), linearTicket(2)];
  const [one] = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  const applied = await applyRows({ db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" }, [one]);
  expect(await changesCard(db, chatId, applied)).toEqual({ mode: "done", rows: applied });

  const [two] = await proposeChanges(db, chatId, [row(2, "priority", "High")], [{ priority: 2 }]);
  // A stale pending copy the caller holds isn't shown twice.
  const card = await changesCard(db, chatId, [...applied, two]);
  expect(card.mode).toBe("pending");
  expect(card.rows.map((r) => [r.externalKey, r.status])).toEqual([
    ["HHA-2", "pending"],
    ["HHA-1", "applied"],
  ]);
});

test("a failed row waits for Apply until it is cancelled or a new proposal replaces it", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1), linearTicket(2)];
  adapter.failUpdates = 2;
  const deps = { db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" as const };
  await applyRows(deps, await proposeChanges(db, chatId, [row(1, "priority", "Urgent"), row(2, "priority", "High")], [{ priority: 1 }, { priority: 2 }]));
  expect((await pendingChanges(db, chatId)).map((r) => [r.externalKey, r.status])).toEqual([
    ["HHA-1", "failed"],
    ["HHA-2", "failed"],
  ]);

  // A corrected proposal for HHA-1's priority replaces the failed row.
  await proposeChanges(db, chatId, [row(1, "priority", "Low")], [{ priority: 4 }]);
  expect((await pendingChanges(db, chatId)).map((r) => [r.externalKey, r.to, r.status])).toEqual([
    ["HHA-2", "High", "failed"],
    ["HHA-1", "Low", "pending"],
  ]);

  await cancelRows(db, chatId, (await pendingChanges(db, chatId)).map((r) => r.id));
  expect(await pendingChanges(db, chatId)).toEqual([]);
  expect((await changesThisChat(db, chatId)).map((r) => r.status)).toEqual(["cancelled", "cancelled", "cancelled"]);
});

test("a cancelled row is not applied", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1)];
  const rows = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  await cancelRows(db, chatId, rows.map((r) => r.id));
  const after = await applyRows({ db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" }, rows);
  expect(after.map((r) => r.status)).toEqual(["cancelled"]);
  expect(adapter.updates).toEqual([]);
});

test("two Applies at once write each row once", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1)];
  const rows = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  const deps = { db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" as const };

  const [a, b] = await Promise.all([applyRows(deps, rows), applyRows(deps, rows)]);
  expect(adapter.updates).toHaveLength(1);
  expect([...a, ...b].map((r) => r.status)).toEqual(["applied", "applied"]);
  const events = await db.all<{ detail_json: string }>("SELECT detail_json FROM item_events WHERE kind = 'ticket_changed' AND detail_json LIKE ?", [
    `%${chatId}%`,
  ]);
  expect(events).toHaveLength(1);
});

test("a Cancel that lands before the claim means no write", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1)];
  const rows = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  // The rows are read, then the Cancel lands before the row is claimed.
  const realAll = db.all.bind(db);
  const racing = {
    ...db,
    all: async <T>(sql: string, params: unknown[]): Promise<T[]> => {
      const read = await realAll<T>(sql, params);
      if (sql.includes("id IN")) await cancelRows(db, chatId, rows.map((r) => r.id));
      return read;
    },
  };
  const after = await applyRows({ db: racing, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" }, rows);
  expect(after.map((r) => r.status)).toEqual(["cancelled"]);
  expect(adapter.updates).toEqual([]);
});

test("a row keeps the ticket's url from when it was proposed", async () => {
  const chatId = crypto.randomUUID();
  const [proposed] = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  expect(proposed.url).toBe("https://linear.app/acme/issue/HHA-1");
  expect((await changesThisChat(db, chatId)).map((r) => r.url)).toEqual(["https://linear.app/acme/issue/HHA-1"]);
  expect((await pendingChanges(db, chatId)).map((r) => r.url)).toEqual(["https://linear.app/acme/issue/HHA-1"]);
});

test("Apply applies 150 waiting rows in one call", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  const ns = Array.from({ length: 150 }, (_, i) => i + 1);
  adapter.tickets = ns.map((n) => linearTicket(n));
  const rows = await proposeChanges(
    db,
    chatId,
    ns.map((n) => row(n, "priority", "Urgent")),
    ns.map(() => ({ priority: 1 })),
  );
  const after = await applyRows({ db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" }, rows);
  expect(after.map((r) => r.externalKey)).toEqual(ns.map((n) => `HHA-${n}`));
  expect(after.every((r) => r.status === "applied")).toBe(true);
  expect(adapter.updates).toHaveLength(150);
  expect(await pendingChanges(db, chatId)).toEqual([]);
});

test("the claim marks a row applying until the write is done, then applied", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1)];
  const rows = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  const during: { status: string; claimed_at: number | null; applied_at: number | null }[] = [];
  const realUpdate = adapter.updateTicket.bind(adapter);
  adapter.updateTicket = async (externalId, changes) => {
    during.push((await db.first("SELECT status, claimed_at, applied_at FROM chat_changes WHERE id = ?", [rows[0].id]))!);
    return realUpdate(externalId, changes);
  };
  await applyRows({ db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" }, rows);
  expect(during).toEqual([{ status: "applying", claimed_at: expect.any(Number), applied_at: null }]);
  const after = await db.first<{ status: string; applied_at: number | null }>("SELECT status, applied_at FROM chat_changes WHERE id = ?", [rows[0].id]);
  expect(after).toEqual({ status: "applied", applied_at: expect.any(Number) });
});

test("a row claimed moments ago is not claimed again and doesn't wait for Apply", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1)];
  const rows = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  await markApplying(rows[0].id, 1000);

  const after = await applyRows({ db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" }, rows);
  expect(after.map((r) => r.status)).toEqual(["applying"]);
  expect(adapter.updates).toEqual([]);
  expect(await pendingChanges(db, chatId)).toEqual([]);
  await cancelRows(db, chatId, [rows[0].id]);
  expect((await changesThisChat(db, chatId)).map((r) => r.status)).toEqual(["applying"]);
});

test("a row left applying for 5 minutes waits as interrupted, and Apply claims and applies it", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1)];
  const rows = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  await markApplying(rows[0].id, STALE_MS);

  const waiting = await pendingChanges(db, chatId);
  expect(waiting.map((r) => [r.externalKey, r.status, r.error])).toEqual([["HHA-1", "failed", INTERRUPTED]]);
  const card = await changesCard(db, chatId, []);
  expect(card.mode).toBe("pending");
  expect(card.rows.map((r) => [r.status, r.error])).toEqual([["failed", INTERRUPTED]]);

  const after = await applyRows({ db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" }, waiting);
  expect(after.map((r) => [r.status, r.error])).toEqual([["applied", null]]);
  expect(adapter.updates).toEqual([{ externalId: "issue-1", changes: { priority: 1 } }]);
  expect(await pendingChanges(db, chatId)).toEqual([]);
});

// While the first Apply's adapter call runs, `meanwhile` changes the row as a slow call would let
// another Apply or a Cancel do once the claim went stale.
async function slowApply(meanwhile: (id: string) => Promise<unknown>, fail: boolean) {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1)];
  const rows = await proposeChanges(db, chatId, [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  const realUpdate = adapter.updateTicket.bind(adapter);
  adapter.updateTicket = async (externalId, changes) => {
    await meanwhile(rows[0].id);
    if (fail) throw new Error("ticket system is down");
    return realUpdate(externalId, changes);
  };
  const after = await applyRows({ db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear" }, rows);
  const stored = await db.first<{ status: string; error: string | null; claimed_at: number | null }>(
    "SELECT status, error, claimed_at FROM chat_changes WHERE id = ?",
    [rows[0].id],
  );
  const events = await db.all("SELECT 1 FROM item_events WHERE kind = 'ticket_changed' AND detail_json LIKE ?", [`%${chatId}%`]);
  return { after, stored, events };
}

const reclaim = (claimedAt: number) => (id: string) => db.run("UPDATE chat_changes SET status = 'applying', claimed_at = ? WHERE id = ?", [claimedAt, id]);

test("a row another Apply re-claimed isn't marked applied by the first claimer, and no event is written", async () => {
  const claimedAt = Date.now() + 1000;
  const { after, stored, events } = await slowApply(reclaim(claimedAt), false);
  expect(stored).toEqual({ status: "applying", error: null, claimed_at: claimedAt });
  expect(after.map((r) => r.status)).toEqual(["applying"]);
  expect(events).toEqual([]);
});

test("a row another Apply re-claimed isn't marked failed by the first claimer", async () => {
  const claimedAt = Date.now() + 1000;
  const { after, stored } = await slowApply(reclaim(claimedAt), true);
  expect(stored).toEqual({ status: "applying", error: null, claimed_at: claimedAt });
  expect(after.map((r) => r.status)).toEqual(["applying"]);
});

test("a row cancelled while its write ran stays cancelled, with no event", async () => {
  const { after, stored, events } = await slowApply((id) => db.run("UPDATE chat_changes SET status = 'cancelled' WHERE id = ?", [id]), false);
  expect(stored?.status).toBe("cancelled");
  expect(after.map((r) => r.status)).toEqual(["cancelled"]);
  expect(events).toEqual([]);
});

test("an interrupted row can be cancelled or replaced by a new proposal", async () => {
  const chatId = crypto.randomUUID();
  const [one, two] = await proposeChanges(db, chatId, [row(1, "priority", "Urgent"), row(2, "priority", "High")], [{ priority: 1 }, { priority: 2 }]);
  await markApplying(one.id, STALE_MS);
  await markApplying(two.id, STALE_MS);
  await cancelRows(db, chatId, [one.id]);
  await proposeChanges(db, chatId, [row(2, "priority", "Low")], [{ priority: 4 }]);
  expect((await changesThisChat(db, chatId)).map((r) => [r.externalKey, r.to, r.status])).toEqual([
    ["HHA-1", "Urgent", "cancelled"],
    ["HHA-2", "High", "cancelled"],
    ["HHA-2", "Low", "pending"],
  ]);
});

const rerunRow = (n: number) => ({
  kind: "rerun_checks" as const,
  externalId: `issue-${n}`,
  externalKey: `HHA-${n}`,
  url: `https://linear.app/acme/issue/HHA-${n}`,
  title: `Ticket ${n}`,
  field: "CI",
  from: "test",
  to: "rerun failed",
});

function rerunCode(rerun: CodeReader["rerunChecks"]) {
  const calls: Array<[number, string]> = [];
  const code: CodeReader = {
    read: async () => "",
    search: async () => "",
    prChecks: async () => "",
    failedChecks: async () => [],
    prState: async () => "open",
    rerunChecks: async (prNumber, which) => {
      calls.push([prNumber, which]);
      return rerun(prNumber, which);
    },
  };
  return { code, calls };
}

test("applying a rerun_checks row reruns the PR's checks and lists what was rerun", async () => {
  const chatId = crypto.randomUUID();
  const adapter = new FakeTicketAdapter();
  const { code, calls } = rerunCode(async () => ({ rerun: ["CI", "Vercel"], skipped: ["Codecov"], inProgress: ["Deploy"] }));
  const rows = await proposeChanges(db, chatId, [rerunRow(5)], [{ prNumber: 7, which: "failed" }]);
  const after = await applyRows({ db, adapter, pickUp, chatId, projectId: project.id, sourceKind: "linear", code }, rows);

  expect(calls).toEqual([[7, "failed"]]);
  expect(after.map((r) => [r.kind, r.status, r.to])).toEqual([
    ["rerun_checks", "applied", "reran CI, Vercel; GitHub won't let Phil rerun Codecov; still running: Deploy"],
  ]);
  expect(adapter.updates).toEqual([]);
  const events = await db.all<{ detail_json: string }>("SELECT detail_json FROM item_events WHERE kind = 'ticket_changed' AND detail_json LIKE ?", [
    `%${chatId}%`,
  ]);
  expect(events.map((e) => JSON.parse(e.detail_json))).toEqual([
    { chatId, externalKey: "HHA-5", field: "CI", from: "test", to: "reran CI, Vercel; GitHub won't let Phil rerun Codecov; still running: Deploy" },
  ]);
});

test("a rerun_checks row the GitHub App lacks the permission for fails with the message", async () => {
  const chatId = crypto.randomUUID();
  const message = 'The GitHub App lacks the "Actions: read and write" permission.';
  const { code } = rerunCode(async () => {
    throw new GithubPermissionError(message);
  });
  const rows = await proposeChanges(db, chatId, [rerunRow(6)], [{ prNumber: 8, which: "all" }]);
  const after = await applyRows({ db, adapter: new FakeTicketAdapter(), pickUp, chatId, projectId: project.id, sourceKind: "linear", code }, rows);
  expect(after.map((r) => [r.status, r.error])).toEqual([["failed", message]]);
  expect((await pendingChanges(db, chatId)).map((r) => r.status)).toEqual(["failed"]);
});

test("a rerun_checks row on a merged PR fails with the merged text", async () => {
  const chatId = crypto.randomUUID();
  const message = "PR #9 is merged; there's nothing to rerun.";
  const { code } = rerunCode(async () => {
    throw new Error(message);
  });
  const rows = await proposeChanges(db, chatId, [rerunRow(7)], [{ prNumber: 9, which: "failed" }]);
  const after = await applyRows({ db, adapter: new FakeTicketAdapter(), pickUp, chatId, projectId: project.id, sourceKind: "linear", code }, rows);
  expect(after.map((r) => [r.status, r.error])).toEqual([["failed", message]]);
});

test("rows from another chat are not applied", async () => {
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1)];
  const rows = await proposeChanges(db, crypto.randomUUID(), [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  const after = await applyRows({ db, adapter, pickUp, chatId: crypto.randomUUID(), projectId: project.id, sourceKind: "linear" }, rows);
  expect(after).toEqual([]);
  expect(adapter.updates).toEqual([]);
});
