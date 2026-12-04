import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { type Item, type Project, createProject, getItem, listEvents, setItem, upsertItem } from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";
import { type NewUpdate, enqueueTicketUpdates, retryFailedUpdates } from "../../src/db/ticket-updates";
import { type NotifierDeps, type NotifyEvent, notificationKey, notify } from "../../src/notify/notifier";
import { MAX_ATTEMPTS, deliverDue, retryDelayMs, type DeliveryDeps } from "../../src/ticket-sync/delivery";
import type { TicketSyncSettings } from "../../src/ticket-sync/mapping";
import { ChangeRefusedError, TicketApiError } from "../../src/tickets/types";
import { FakeTicketAdapter, linearTicket } from "../support/fake-ticket-adapter";

const db = d1Sql(env.DB);
const MINUTE = 60_000;

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

// Idempotency keys are unique across the whole table and these tests reuse short ones.
beforeEach(async () => {
  await db.run("DELETE FROM ticket_updates", []);
});

async function setup(ticketSync?: TicketSyncSettings) {
  const project: Project = await createProject(db, {
    name: "Delivery",
    sourceKind: "linear",
    sourceRef: crypto.randomUUID(),
    repo: "acme/shop",
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: ticketSync ? { ticketSync } : {},
  });
  const adapter = new FakeTicketAdapter();
  const clock = { t: 1_000_000 };
  adapter.clock = () => clock.t;
  const notified: NotifyEvent[] = [];
  const deps: DeliveryDeps = {
    db,
    project,
    adapter: async () => adapter,
    statuses: () => adapter.listStatuses(),
    now: () => clock.t,
    notify: async (e) => {
      notified.push(e);
    },
  };
  let n = 0;
  // An item for a new ticket the adapter knows, sitting in `status` (default Todo).
  const item = async (patch: Partial<Item> = {}, status = "s-todo"): Promise<Item> => {
    n++;
    const ticket = linearTicket(n, { externalId: `issue-${crypto.randomUUID()}` });
    adapter.tickets.push(ticket);
    adapter.statusOf.set(ticket.externalId, status);
    const { item: made } = await upsertItem(db, project.id, {
      kind: "linear",
      externalId: ticket.externalId,
      externalKey: ticket.externalKey,
      externalUrl: ticket.url,
      title: ticket.title,
    });
    if (Object.keys(patch).length > 0) await setItem(db, made.id, patch);
    return (await getItem(db, made.id)) as Item;
  };
  const enqueue = (it: Item, updates: NewUpdate[]) => enqueueTicketUpdates(db, it, updates, clock.t);
  const deliver = () => deliverDue(deps);
  const rows = (itemId: string) =>
    db.all<{ id: string; idempotency_key: string; status: string; attempts: number; next_attempt_at: number; last_error: string | null }>(
      "SELECT id, idempotency_key, status, attempts, next_attempt_at, last_error FROM ticket_updates WHERE item_id = ? ORDER BY seq",
      [itemId],
    );
  const reload = async (it: Item) => (await getItem(db, it.id)) as Item;
  return { project, adapter, clock, notified, deps, item, enqueue, deliver, rows, reload };
}

const comment = (key: string, body: string): NewUpdate => ({ key, kind: "comment", body });
const status = (key: string, step: "building" | "pr_opened" | "pr_merged"): NewUpdate => ({ key, kind: "status", step });

describe("deliverDue", { timeout: 30_000 }, () => {
  test("updates for one ticket go in seq order; another ticket's are not held up by a waiting one", async () => {
    const t = await setup();
    const a = await t.item();
    const b = await t.item();
    await t.enqueue(a, [comment("a1", "first on A"), comment("a2", "second on A")]);
    t.clock.t += 1;
    await t.enqueue(b, [comment("b1", "first on B")]);
    // A's first comment fails once (the ticket system is down for it).
    t.adapter.failNext("postComment");

    await t.deliver();
    expect(t.adapter.postedComments.map((c) => c.body)).toEqual(["first on B"]);
    expect((await t.rows(a.id)).map((r) => [r.idempotency_key, r.status, r.attempts])).toEqual([
      ["a1", "pending", 1],
      ["a2", "pending", 0],
    ]);

    t.clock.t += MINUTE;
    await t.deliver();
    expect(t.adapter.postedComments.map((c) => c.body)).toEqual(["first on B", "first on A", "second on A"]);
    expect((await t.rows(a.id)).map((r) => r.status)).toEqual(["delivered", "delivered"]);
  });

  test("first building write records the previous status and moves the ticket", async () => {
    const t = await setup();
    const it = await t.item({ state: "building" }, "s-todo");
    await t.enqueue(it, [status("b", "building")]);

    await t.deliver();

    expect(t.adapter.statusSets).toEqual([{ externalId: it.externalId, statusId: "s-prog" }]);
    const after = await t.reload(it);
    expect(after.ticketStatusBefore).toBe("s-todo");
    expect(after.lastWrittenStatus).toBe("s-prog");
    expect((await t.rows(it.id))[0].status).toBe("delivered");
  });

  test("a status already in place is delivered without a write", async () => {
    const t = await setup();
    // The integration already moved the ticket to In Review.
    const it = await t.item({ state: "pr_open", ticketStatusBefore: "s-todo", lastWrittenStatus: "s-prog" }, "s-rev");
    await t.enqueue(it, [status("pr", "pr_opened")]);

    await t.deliver();

    expect(t.adapter.statusSets).toEqual([]);
    expect((await t.reload(it)).lastWrittenStatus).toBe("s-rev");
    expect((await t.rows(it.id))[0].status).toBe("delivered");
  });

  test("a ticket moved elsewhere is not written: one refusal comment, the update counts as delivered", async () => {
    const t = await setup();
    // Someone moved it back to Backlog after Phil moved it to In Progress.
    const it = await t.item({ state: "pr_open", ticketStatusBefore: "s-todo", lastWrittenStatus: "s-prog" }, "s-backlog");
    await t.enqueue(it, [status("pr", "pr_opened")]);

    await t.deliver();
    await t.deliver();

    expect(t.adapter.statusSets).toEqual([]);
    expect(t.adapter.postedComments.map((c) => [c.body, c.key])).toEqual([
      ["Didn't move this ticket to In Review because it was moved to Backlog.", "pr:refused"],
    ]);
    expect((await t.rows(it.id)).map((r) => [r.idempotency_key, r.status])).toEqual([
      ["pr", "delivered"],
      ["pr:refused", "delivered"],
    ]);
    expect((await t.reload(it)).lastWrittenStatus).toBe("s-prog");
  });

  test("retry after a stop: lastWrittenStatus matches the ticket, so building writes again", async () => {
    const t = await setup();
    // Stop moved the ticket to Backlog (Andrew's choice) and recorded it as Phil's last write.
    const it = await t.item({ state: "building", ticketStatusBefore: "s-todo", lastWrittenStatus: "s-backlog" }, "s-backlog");
    await t.enqueue(it, [status("retry-b", "building")]);

    await t.deliver();

    expect(t.adapter.statusSets).toEqual([{ externalId: it.externalId, statusId: "s-prog" }]);
    const after = await t.reload(it);
    expect(after.lastWrittenStatus).toBe("s-prog");
    expect(after.ticketStatusBefore).toBe("s-todo");
  });

  test("pr_merged writes unless the ticket is already completed", async () => {
    const t = await setup();
    t.adapter.statuses.push({ id: "s-shipped", name: "Shipped", type: "completed" });
    // Moved by a person to Backlog: the merge is a fact, so it is written anyway.
    const moved = await t.item({ ticketStatusBefore: "s-todo", lastWrittenStatus: "s-rev" }, "s-backlog");
    // Already in a completed state (not the mapped one): left alone.
    const shipped = await t.item({ ticketStatusBefore: "s-todo", lastWrittenStatus: "s-rev" }, "s-shipped");
    await t.enqueue(moved, [status("m1", "pr_merged")]);
    await t.enqueue(shipped, [status("m2", "pr_merged")]);

    await t.deliver();

    expect(t.adapter.statusSets).toEqual([{ externalId: moved.externalId, statusId: "s-done" }]);
    expect((await t.reload(moved)).lastWrittenStatus).toBe("s-done");
    expect((await t.rows(shipped.id))[0].status).toBe("delivered");
    expect(t.adapter.postedComments).toEqual([]);
  });

  test("a step with no mapped status adds its label instead (phil-building, phil-pr)", async () => {
    const t = await setup({ building: null, prOpened: null, prMerged: null, onFailure: { status: "keep", label: true, comment: true } });
    const building = await t.item({ state: "building" });
    const pr = await t.item({ state: "pr_open" });
    const merged = await t.item();
    await t.enqueue(building, [status("b", "building")]);
    t.clock.t += 1;
    await t.enqueue(pr, [status("pr", "pr_opened")]);
    t.clock.t += 1;
    await t.enqueue(merged, [status("m", "pr_merged")]);

    await t.deliver();

    expect(t.adapter.statusSets).toEqual([]);
    // PR merged has no label of its own: nothing is written for it.
    expect(t.adapter.labelCalls).toEqual([
      { externalId: building.externalId, label: "phil-building", op: "add" },
      { externalId: pr.externalId, label: "phil-pr", op: "add" },
    ]);
    for (const it of [building, pr, merged]) {
      expect((await t.rows(it.id))[0].status).toBe("delivered");
      expect((await t.reload(it)).ticketStatusBefore).toBeNull();
    }
  });

  test("PR opened replacing a building status that never went out moves the ticket as Phil's first move, with no refusal", async () => {
    const t = await setup();
    const it = await t.item({ state: "pr_open" }, "s-todo");
    // The building row was still waiting (an outage) when the PR opened, and is superseded by it.
    await t.enqueue(it, [status("b", "building"), status("pr", "pr_opened")]);

    await t.deliver();

    expect(t.adapter.statusSets).toEqual([{ externalId: it.externalId, statusId: "s-rev" }]);
    expect(t.adapter.postedComments).toEqual([]);
    const after = await t.reload(it);
    expect(after.ticketStatusBefore).toBe("s-todo");
    expect(after.lastWrittenStatus).toBe("s-rev");
    expect((await t.rows(it.id)).map((r) => [r.idempotency_key, r.status])).toEqual([
      ["b", "superseded"],
      ["pr", "delivered"],
    ]);
  });

  test("a forward step for an item no longer at that step writes nothing (no status, no label)", async () => {
    const t = await setup();
    const labelsOnly = await setup({ building: null, prOpened: null, prMerged: null, onFailure: { status: "keep", label: true, comment: true } });
    const stopped = await t.item({ state: "stopped" }, "s-todo");
    const dropped = await t.item({ state: "dropped" }, "s-todo");
    const failed = await labelsOnly.item({ state: "failed" }, "s-todo");
    await t.enqueue(stopped, [status("sb", "building")]);
    await t.enqueue(dropped, [status("dp", "pr_opened")]);
    await labelsOnly.enqueue(failed, [status("fb", "building")]);

    await t.deliver();
    await labelsOnly.deliver();

    expect(t.adapter.statusSets).toEqual([]);
    expect(labelsOnly.adapter.labelCalls).toEqual([]);
    for (const [s, it] of [[t, stopped], [t, dropped], [labelsOnly, failed]] as const) {
      expect((await s.rows(it.id))[0].status).toBe("delivered");
      expect((await s.reload(it)).ticketStatusBefore).toBeNull();
    }
  });

  test("a 503 retries after 1, 5, 15 and 60 minutes, then hourly, and fails on the 27th attempt", async () => {
    expect([0, 1, 2, 3, 4, 10, 25].map(retryDelayMs)).toEqual([1, 5, 15, 60, 60, 60, 60].map((m) => m * MINUTE));
    expect(MAX_ATTEMPTS).toBe(27);
    const t = await setup();
    const it = await t.item();
    await t.enqueue(it, [comment("c", "hello")]);
    t.adapter.failNext("postComment", new TicketApiError("unavailable", 503, true), MAX_ATTEMPTS);

    const waits: number[] = [];
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
      await t.deliver();
      const [row] = await t.rows(it.id);
      expect(row).toMatchObject({ status: "pending", attempts: attempt, last_error: "unavailable" });
      waits.push(row.next_attempt_at - t.clock.t);
      // Not due a moment before its time.
      t.clock.t = row.next_attempt_at - 1;
      await t.deliver();
      expect((await t.rows(it.id))[0].attempts).toBe(attempt);
      t.clock.t = row.next_attempt_at;
    }
    expect(waits.slice(0, 5)).toEqual([1, 5, 15, 60, 60].map((m) => m * MINUTE));
    expect(new Set(waits.slice(3))).toEqual(new Set([60 * MINUTE]));
    expect(t.notified).toEqual([]);

    await t.deliver();
    expect((await t.rows(it.id))[0]).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(t.notified).toHaveLength(1);
    expect(t.adapter.postedComments).toEqual([]);
  });

  test("a 404 or an unknown state id fails at once; later updates for the ticket still go", async () => {
    // The mapped building state was deleted from the team.
    const t = await setup({ building: "s-gone", prOpened: "s-rev", prMerged: "s-done", onFailure: { status: "keep", label: true, comment: true } });
    const it = await t.item({ state: "building" });
    await t.enqueue(it, [status("b", "building"), comment("c", "Started building.")]);

    await t.deliver();

    const rows = await t.rows(it.id);
    expect(rows.map((r) => [r.idempotency_key, r.status, r.attempts])).toEqual([
      ["b", "failed", 1],
      ["c", "delivered", 0],
    ]);
    expect(rows[0].last_error).toContain("isn't one of this team's");
    expect(t.adapter.postedComments.map((c) => c.body)).toEqual(["Started building."]);

    // A ticket that is gone (or out of scope) answers 404.
    const gone = await t.item({ state: "building" });
    t.adapter.tickets = t.adapter.tickets.filter((x) => x.externalId !== gone.externalId);
    await t.enqueue(gone, [status("gb", "building")]);
    await t.deliver();
    expect((await t.rows(gone.id))[0]).toMatchObject({ status: "failed", attempts: 1 });
    expect(t.notified.map((e) => e.kind === "ticket_sync_failed" && e.itemId)).toEqual([it.id, gone.id]);
  });

  test("one ticket_sync_failed email per failure episode, not per failed row", async () => {
    const t = await setup();
    // Through the real notifier, so what counts is the emails it sends (it dedupes by key).
    const emails: { to: string; subject: string; text: string }[] = [];
    const notifier: NotifierDeps = {
      db,
      send: async (m) => {
        emails.push(m);
      },
      defaultEmail: "owner@example.com",
      baseUrl: "https://factory.test",
      now: () => t.clock.t,
      sleep: async () => {},
    };
    t.deps.notify = async (e) => {
      t.notified.push(e);
      return notify(notifier, e);
    };
    const it = await t.item();
    await t.enqueue(it, [comment("c1", "one"), comment("c2", "two")]);
    const refused = new ChangeRefusedError("Comments are locked.");
    t.adapter.failNext("postComment", refused, 2);

    await t.deliver();

    const rows = await t.rows(it.id);
    expect(rows.map((r) => r.status)).toEqual(["failed", "failed"]);
    expect(t.notified).toEqual([
      {
        kind: "ticket_sync_failed",
        itemId: it.id,
        title: it.title,
        ticketKey: it.externalKey,
        updateId: rows[0].id,
        episode: expect.any(Number),
        error: "Comments are locked.",
      },
    ]);
    expect(emails).toHaveLength(1);

    // The same failure told again (a replay) sends nothing more.
    expect(await t.deps.notify(t.notified[0])).toBe("duplicate");
    expect(emails).toHaveLength(1);

    // Retry sync, later, puts them back; the same row failing again is a new episode, emailed again.
    t.clock.t += 10 * MINUTE;
    await retryFailedUpdates(db, it.id, t.clock.t);
    t.adapter.failNext("postComment", refused, 2);
    await t.deliver();
    expect(t.notified.map((e) => e.kind === "ticket_sync_failed" && e.updateId)).toEqual([rows[0].id, rows[0].id, rows[0].id]);
    expect(notificationKey(t.notified[2])).not.toBe(notificationKey(t.notified[0]));
    expect(emails).toHaveLength(2);
  });

  test("a comment already on the ticket is not posted again, even on the row's first try", async () => {
    const t = await setup();
    const it = await t.item();
    await t.enqueue(it, [comment("c", "Started building.")]);
    // The post landed, then the isolate went away before the row was settled: still attempts 0.
    const landed = await t.adapter.postComment(it.externalId, "Started building.", { key: "c" });

    await t.deliver();

    expect(t.adapter.postedComments).toHaveLength(1);
    expect((await t.rows(it.id))[0]).toMatchObject({ status: "delivered", attempts: 0 });
    const posted = (await listEvents(db, it.id)).filter((e) => e.kind === "comment_posted");
    expect(posted.map((e) => e.detail.commentId)).toEqual([landed.id]);
  });

  test("a comment whose post timed out after landing is found by its key and not posted again", async () => {
    const t = await setup();
    const it = await t.item();
    await t.enqueue(it, [comment("c", "PR opened: https://github.com/acme/shop/pull/7")]);
    // The comment is created, but the answer never comes back.
    const post = t.adapter.postComment.bind(t.adapter);
    t.adapter.postComment = async (externalId, body, opts) => {
      await post(externalId, body, opts);
      t.adapter.postComment = post;
      throw new TicketApiError("timed out", 504, true);
    };

    await t.deliver();
    expect((await t.rows(it.id))[0]).toMatchObject({ status: "pending", attempts: 1 });

    t.clock.t += MINUTE;
    await t.deliver();

    expect(t.adapter.postedComments).toHaveLength(1);
    expect((await t.rows(it.id))[0].status).toBe("delivered");
    const posted = (await listEvents(db, it.id)).filter((e) => e.kind === "comment_posted");
    expect(posted.map((e) => e.detail.commentId)).toEqual([t.adapter.postedComments[0].id]);
  });

  test("a delivered comment records comment_posted with its id", async () => {
    const t = await setup();
    const it = await t.item();
    await t.enqueue(it, [comment("c", "Started building.")]);

    await t.deliver();

    expect(t.adapter.postedComments).toEqual([{ externalId: it.externalId, body: "Started building.", id: expect.any(String), key: "c", at: t.clock.t }]);
    const posted = (await listEvents(db, it.id)).filter((e) => e.kind === "comment_posted");
    expect(posted.map((e) => e.detail.commentId)).toEqual([t.adapter.postedComments[0].id]);
  });
});
