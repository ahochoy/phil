// The ticket changes a chat proposes or makes, kept in chat_changes (migrations/0003_chat_changes.sql).
// Each row is one field of one ticket, so one adapter call per row: a failure part-way through a set of
// changes leaves every row saying exactly what did and didn't happen.
import { appendEvent, getItemByExternal, type ItemState, type SourceKind } from "../db/repo";
import type { SqlDb } from "../db/sql";
import type { Ticket, TicketAdapter, TicketChanges } from "../tickets/types";

export type ChangeRow = {
  id: string;
  kind: "update" | "pick_up";
  externalId: string;
  externalKey: string;
  title: string;
  field: string;
  from: string | null;
  to: string;
  status: "pending" | "applied" | "failed" | "cancelled";
  error: string | null;
};

export type ChangesCard = { mode: "pending" | "done"; rows: ChangeRow[] };

/** Queues a ticket for Phil, as the phil label or a pick-up mention does. Already-active items are left alone. */
export type PickUp = (ticket: Ticket) => Promise<{ started: boolean; state: ItemState }>;

type Row = {
  id: string;
  chat_id: string;
  seq: number;
  kind: "update" | "pick_up";
  external_id: string;
  external_key: string;
  title: string;
  field: string;
  from_value: string | null;
  to_value: string;
  changes_json: string;
  status: ChangeRow["status"];
  error: string | null;
};

function fromRow(row: Row): ChangeRow {
  return {
    id: row.id,
    kind: row.kind,
    externalId: row.external_id,
    externalKey: row.external_key,
    title: row.title,
    field: row.field,
    from: row.from_value,
    to: row.to_value,
    status: row.status,
    error: row.error,
  };
}

/**
 * Stores proposed changes as pending rows, in order; `changes[i]` is the TicketChanges for `rows[i]`.
 * A new row for the same ticket and field replaces (cancels) an older pending one, so a corrected
 * proposal doesn't leave both on the card.
 */
export async function proposeChanges(
  db: SqlDb,
  chatId: string,
  rows: Omit<ChangeRow, "id" | "status" | "error">[],
  changes: TicketChanges[],
): Promise<ChangeRow[]> {
  if (rows.length !== changes.length) throw new Error("proposeChanges: one TicketChanges per row");
  const last = await db.first<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM chat_changes WHERE chat_id = ?", [chatId]);
  let seq = last?.seq ?? 0;
  const now = Date.now();
  const created: ChangeRow[] = [];
  const statements: { sql: string; params: unknown[] }[] = [];
  rows.forEach((row, i) => {
    const id = crypto.randomUUID();
    statements.push({
      sql: "UPDATE chat_changes SET status = 'cancelled' WHERE chat_id = ? AND external_id = ? AND field = ? AND status = 'pending'",
      params: [chatId, row.externalId, row.field],
    });
    statements.push({
      sql: `INSERT INTO chat_changes (id, chat_id, seq, kind, external_id, external_key, title, field, from_value, to_value,
                                      changes_json, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      params: [id, chatId, ++seq, row.kind, row.externalId, row.externalKey, row.title, row.field, row.from, row.to, JSON.stringify(changes[i]), now],
    });
    created.push({ ...row, id, status: "pending", error: null });
  });
  await db.batch(statements);
  return created;
}

export async function pendingChanges(db: SqlDb, chatId: string): Promise<ChangeRow[]> {
  const rows = await db.all<Row>("SELECT * FROM chat_changes WHERE chat_id = ? AND status = 'pending' ORDER BY seq", [chatId]);
  return rows.map(fromRow);
}

/** Every change in the chat, oldest first, for the prompt's summary of what was proposed and done. */
export async function changesThisChat(db: SqlDb, chatId: string): Promise<ChangeRow[]> {
  const rows = await db.all<Row>("SELECT * FROM chat_changes WHERE chat_id = ? ORDER BY seq", [chatId]);
  return rows.map(fromRow);
}

export async function cancelPending(db: SqlDb, chatId: string): Promise<void> {
  await db.run("UPDATE chat_changes SET status = 'cancelled' WHERE chat_id = ? AND status = 'pending'", [chatId]);
}

export type ApplyDeps = { db: SqlDb; adapter: TicketAdapter; pickUp: PickUp; chatId: string; projectId: string; sourceKind: SourceKind };

/**
 * Applies the given rows of this chat in the order they were proposed and returns them as they now
 * stand. Pending and failed rows run (so Apply again retries a failure); applied and cancelled rows are
 * left alone. Rows are re-read from the table, so a caller's stale copy can't run a row twice or run
 * another chat's row. Each success is recorded as a ticket_changed event, against the ticket's item
 * when there is one.
 */
export async function applyRows(deps: ApplyDeps, rows: ChangeRow[]): Promise<ChangeRow[]> {
  if (rows.length === 0) return [];
  const { db } = deps;
  const ids = rows.map((r) => r.id);
  const current = await db.all<Row>(
    `SELECT * FROM chat_changes WHERE chat_id = ? AND id IN (${ids.map(() => "?").join(", ")}) ORDER BY seq`,
    [deps.chatId, ...ids],
  );
  const out: ChangeRow[] = [];
  for (const row of current) {
    if (row.status !== "pending" && row.status !== "failed") {
      out.push(fromRow(row));
      continue;
    }
    try {
      let to = row.to_value;
      if (row.kind === "pick_up") {
        const result = await deps.pickUp(await deps.adapter.getTicket(row.external_id));
        // Picking up an item that is already active changes nothing; the row says so.
        if (!result.started) to = `already ${result.state}`;
      } else {
        await deps.adapter.updateTicket(row.external_id, JSON.parse(row.changes_json) as TicketChanges);
      }
      await db.run("UPDATE chat_changes SET status = 'applied', error = NULL, to_value = ?, applied_at = ? WHERE id = ?", [to, Date.now(), row.id]);
      const item = await getItemByExternal(db, deps.projectId, deps.sourceKind, row.external_id);
      await appendEvent(db, item?.id ?? null, "ticket_changed", {
        chatId: deps.chatId,
        externalKey: row.external_key,
        field: row.field,
        from: row.from_value,
        to,
      });
      out.push(fromRow({ ...row, status: "applied", error: null, to_value: to }));
    } catch (err) {
      // The write may have landed before the error (Linear re-checks scope after updating); the row
      // still reads failed, with the message, and Apply again would retry it.
      const message = err instanceof Error ? err.message : String(err);
      await db.run("UPDATE chat_changes SET status = 'failed', error = ? WHERE id = ?", [message, row.id]);
      out.push(fromRow({ ...row, status: "failed", error: message }));
    }
  }
  return out;
}
