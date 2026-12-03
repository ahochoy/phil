import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, test } from "vitest";
import { applyRows, cancelRows, changesCard, changesThisChat, pendingChanges, proposeChanges, type PickUp } from "../../src/chat/changes";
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
  title: `Ticket ${n}`,
  field,
  from: null,
  to,
});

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

test("rows from another chat are not applied", async () => {
  const adapter = new FakeTicketAdapter();
  adapter.tickets = [linearTicket(1)];
  const rows = await proposeChanges(db, crypto.randomUUID(), [row(1, "priority", "Urgent")], [{ priority: 1 }]);
  const after = await applyRows({ db, adapter, pickUp, chatId: crypto.randomUUID(), projectId: project.id, sourceKind: "linear" }, rows);
  expect(after).toEqual([]);
  expect(adapter.updates).toEqual([]);
});
