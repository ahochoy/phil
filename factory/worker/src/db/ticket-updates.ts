// The queue of writes to a ticket (a status move, a label, a comment). Builds and webhooks only add rows; the
// project agent's delivery reads them in order and calls the ticket API. Nothing here talks to Linear or GitHub.
import type { Item } from "./repo";
import type { SqlDb } from "./sql";

export type StatusStep = "building" | "pr_opened" | "pr_merged" | "previous" | "chosen";

export type NewUpdate = { key: string } & (
  | { kind: "status"; step: StatusStep; statusId?: string }
  | { kind: "add_label" | "remove_label"; label: string }
  | { kind: "comment"; body: string }
);
export type UpdateKind = NewUpdate["kind"];
export type UpdateStatus = "pending" | "delivered" | "failed" | "superseded";

export type TicketUpdate = NewUpdate & {
  id: string;
  projectId: string;
  itemId: string;
  ticketId: string;
  // Per ticket, in the order the updates were made.
  seq: number;
  status: UpdateStatus;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
};

type UpdateRow = {
  id: string;
  project_id: string;
  item_id: string;
  ticket_id: string;
  seq: number;
  kind: UpdateKind;
  payload_json: string;
  idempotency_key: string;
  status: UpdateStatus;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
};

function updateFromRow(row: UpdateRow): TicketUpdate {
  return {
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    ticketId: row.ticket_id,
    seq: row.seq,
    key: row.idempotency_key,
    kind: row.kind,
    ...(JSON.parse(row.payload_json) as object),
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  } as TicketUpdate;
}

// What the kind needs, apart from the key and kind (which have columns of their own).
function payloadOf(update: NewUpdate): string {
  switch (update.kind) {
    case "status":
      return JSON.stringify({ step: update.step, statusId: update.statusId });
    case "add_label":
    case "remove_label":
      return JSON.stringify({ label: update.label });
    case "comment":
      return JSON.stringify({ body: update.body });
  }
}

/**
 * The statements that add `updates` to the item's ticket: one INSERT OR IGNORE per update (a key already in
 * the queue is left alone), with seq the ticket's highest + 1. Each status row is followed by a statement that
 * supersedes the ticket's older pending and failed status rows, so only the newest status is ever delivered.
 * A replayed older key finds its own row and supersedes only rows older than that.
 */
export function enqueueStatements(
  item: Pick<Item, "id" | "projectId" | "externalId">,
  updates: NewUpdate[],
  now: number,
): { sql: string; params: unknown[] }[] {
  const statements: { sql: string; params: unknown[] }[] = [];
  for (const update of updates) {
    statements.push({
      sql: `INSERT OR IGNORE INTO ticket_updates
              (id, project_id, item_id, ticket_id, seq, kind, payload_json, idempotency_key, status, attempts, next_attempt_at, created_at)
            VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM ticket_updates WHERE project_id = ? AND ticket_id = ?),
                    ?, ?, ?, 'pending', 0, ?, ?)`,
      params: [
        crypto.randomUUID(),
        item.projectId,
        item.id,
        item.externalId,
        item.projectId,
        item.externalId,
        update.kind,
        payloadOf(update),
        update.key,
        now,
        now,
      ],
    });
    if (update.kind === "status") {
      statements.push({
        sql: `UPDATE ticket_updates SET status = 'superseded'
              WHERE project_id = ? AND ticket_id = ? AND kind = 'status' AND status IN ('pending', 'failed')
                AND seq < (SELECT seq FROM ticket_updates WHERE idempotency_key = ?)`,
        params: [item.projectId, item.externalId, update.key],
      });
    }
  }
  return statements;
}

export async function enqueueTicketUpdates(
  db: SqlDb,
  item: Pick<Item, "id" | "projectId" | "externalId">,
  updates: NewUpdate[],
  now: number,
): Promise<void> {
  await db.batch(enqueueStatements(item, updates, now));
}

// A ticket's updates go in order, so its lowest-seq pending row is the only one that can be due. A failed row
// no longer blocks the ones after it.
const FIRST_PENDING = `u.status = 'pending'
  AND u.seq = (SELECT MIN(f.seq) FROM ticket_updates f WHERE f.project_id = u.project_id AND f.ticket_id = u.ticket_id AND f.status = 'pending')`;

export async function dueUpdates(db: SqlDb, projectId: string, now: number, limit: number): Promise<TicketUpdate[]> {
  const rows = await db.all<UpdateRow>(
    `SELECT u.* FROM ticket_updates u
     WHERE u.project_id = ? AND ${FIRST_PENDING} AND u.next_attempt_at <= ?
     ORDER BY u.next_attempt_at, u.created_at, u.seq LIMIT ?`,
    [projectId, now, limit],
  );
  return rows.map(updateFromRow);
}

export async function markDelivered(db: SqlDb, id: string, now: number): Promise<void> {
  await db.run("UPDATE ticket_updates SET status = 'delivered', delivered_at = ?, last_error = NULL WHERE id = ?", [now, id]);
}

// Still pending, to be tried again at nextAttemptAt.
export async function markRetry(db: SqlDb, id: string, r: { attempts: number; nextAttemptAt: number; error: string }): Promise<void> {
  await db.run("UPDATE ticket_updates SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?", [r.attempts, r.nextAttemptAt, r.error, id]);
}

// Gives up on the update. firstFailure is true when the item had no other failed row, so the caller tells the
// user once and not once per update.
export async function markFailed(db: SqlDb, id: string, r: { attempts: number; error: string }): Promise<{ firstFailure: boolean }> {
  const others = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM ticket_updates WHERE status = 'failed' AND id != ? AND item_id = (SELECT item_id FROM ticket_updates WHERE id = ?)",
    [id, id],
  );
  await db.run("UPDATE ticket_updates SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?", [r.attempts, r.error, id]);
  return { firstFailure: (others?.n ?? 0) === 0 };
}

/**
 * Work on the ticket ended (Stop, close, unlabel, delete, drop): its "starts building" and "PR opened"
 * status rows not yet delivered are set aside, so one held up by an outage (or failed, then retried) never
 * moves the ticket forward after the work stopped.
 */
export function supersedeForwardStatusesStatement(projectId: string, ticketId: string): { sql: string; params: unknown[] } {
  return {
    sql: `UPDATE ticket_updates SET status = 'superseded'
          WHERE project_id = ? AND ticket_id = ? AND kind = 'status' AND status IN ('pending', 'failed')
            AND json_extract(payload_json, '$.step') IN ('building', 'pr_opened')`,
    params: [projectId, ticketId],
  };
}

// Drops everything still pending for the ticket (its item went away, so nothing more should be written to it).
export async function supersedePending(db: SqlDb, projectId: string, ticketId: string): Promise<void> {
  await db.run("UPDATE ticket_updates SET status = 'superseded' WHERE project_id = ? AND ticket_id = ? AND status = 'pending'", [projectId, ticketId]);
}

// Puts the item's failed rows back in the queue, due now with a fresh attempt count. Returns how many.
export async function retryFailedUpdates(db: SqlDb, itemId: string, now: number): Promise<number> {
  return db.run("UPDATE ticket_updates SET status = 'pending', attempts = 0, next_attempt_at = ? WHERE item_id = ? AND status = 'failed'", [now, itemId]);
}

// When the project's next update falls due, or null when nothing is pending: the time to set the alarm for.
export async function nextDueAt(db: SqlDb, projectId: string): Promise<number | null> {
  const row = await db.first<{ at: number | null }>(
    `SELECT MIN(u.next_attempt_at) AS at FROM ticket_updates u WHERE u.project_id = ? AND ${FIRST_PENDING}`,
    [projectId],
  );
  return row?.at ?? null;
}

export type SyncState = "in_sync" | "retrying" | "failed";

// Failed if any of the item's updates failed; retrying if one is pending after a failed try; else in sync (an
// update that hasn't been tried yet is just on its way).
export async function syncStates(db: SqlDb, projectId: string): Promise<Map<string, SyncState>> {
  const rows = await db.all<{ id: string; failed: number; retrying: number }>(
    `SELECT i.id AS id,
            COALESCE(MAX(u.status = 'failed'), 0) AS failed,
            COALESCE(MAX(u.status = 'pending' AND u.attempts > 0), 0) AS retrying
     FROM items i LEFT JOIN ticket_updates u ON u.item_id = i.id AND u.status IN ('failed', 'pending')
     WHERE i.project_id = ? GROUP BY i.id`,
    [projectId],
  );
  return new Map(rows.map((r) => [r.id, r.failed ? "failed" : r.retrying ? "retrying" : "in_sync"]));
}

// The item's updates that were given up on, newest first, for the item's detail. lastError was stored redacted.
export async function failedUpdatesOf(
  db: SqlDb,
  itemId: string,
): Promise<{ id: string; kind: UpdateKind; lastError: string | null; createdAt: number }[]> {
  const rows = await db.all<{ id: string; kind: UpdateKind; last_error: string | null; created_at: number }>(
    "SELECT id, kind, last_error, created_at FROM ticket_updates WHERE item_id = ? AND status = 'failed' ORDER BY created_at DESC, seq DESC",
    [itemId],
  );
  return rows.map((r) => ({ id: r.id, kind: r.kind, lastError: r.last_error, createdAt: r.created_at }));
}

export async function syncStateOf(db: SqlDb, itemId: string): Promise<SyncState> {
  const row = await db.first<{ failed: number; retrying: number }>(
    `SELECT COALESCE(MAX(status = 'failed'), 0) AS failed,
            COALESCE(MAX(status = 'pending' AND attempts > 0), 0) AS retrying
     FROM ticket_updates WHERE item_id = ? AND status IN ('failed', 'pending')`,
    [itemId],
  );
  return row?.failed ? "failed" : row?.retrying ? "retrying" : "in_sync";
}
