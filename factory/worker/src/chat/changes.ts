// The ticket changes a chat proposes or makes, kept in chat_changes (migrations/0003_chat_changes.sql, rebuilt by 0004).
// Each row is one field of one ticket, so one adapter call per row: a failure part-way through a set of
// changes leaves every row saying exactly what did and didn't happen.
import type { RevisionAsk } from "../builds";
import type { CodeReader } from "../code/github-code";
import type { RerunResult, RerunWhich } from "../code/github-prs";
import { appendEvent, getItemByExternal, type Item, type ItemState, type SourceKind } from "../db/repo";
import type { SqlDb } from "../db/sql";
import type { Ticket, TicketAdapter, TicketChanges } from "../tickets/types";

// update: a ticket's field. pick_up: queues the ticket for Phil. rerun_checks: reruns the checks of a
// PR Phil opened for the ticket (field "CI"). revise_pr: queues a revision of that PR (field "revision").
export type ChangeKind = "update" | "pick_up" | "rerun_checks" | "revise_pr";

/** What a rerun_checks row keeps in changes_json. */
export type RerunChanges = { prNumber: number; which: RerunWhich };

/** What a revise_pr row keeps in changes_json: the whole instruction (the row's `to` is cut short). */
export type ReviseChanges = { prNumber: number; instruction: string; emptyCommit: boolean };

/** Queues a revision of the item's open PR. Returns why it was refused, or null once it is queued. */
export type Revise = (item: Item, ask: RevisionAsk) => Promise<string | null>;

export type ChangeRow = {
  id: string;
  kind: ChangeKind;
  externalId: string;
  externalKey: string;
  // The ticket's link when the change was proposed, or for a PR kind (rerun_checks, revise_pr) the PR's;
  // null on rows from before it was kept.
  url: string | null;
  title: string;
  field: string;
  from: string | null;
  to: string;
  // applying: claimed by an Apply whose write hasn't finished. One left applying for INTERRUPTED_MS
  // reads as failed with the INTERRUPTED error, and waits for Apply like any failed row.
  status: "pending" | "applying" | "applied" | "failed" | "cancelled";
  error: string | null;
};

/** How long a row may stay applying before it counts as interrupted (a crash or eviction mid-write). */
export const INTERRUPTED_MS = 5 * 60_000;
export const INTERRUPTED = "Interrupted before it finished; tap Apply to retry";

// The rows that wait for Apply: pending, failed, and applying ones whose claim is INTERRUPTED_MS old.
// Takes one parameter, the cutoff (see `cutoff`). A claim without a time can't happen, but would wait too.
const WAITING = "(status IN ('pending', 'failed') OR (status = 'applying' AND (claimed_at IS NULL OR claimed_at <= ?)))";
const cutoff = () => Date.now() - INTERRUPTED_MS;

// D1 allows at most 100 bound parameters per query, so id lists are read in chunks.
const IDS_PER_QUERY = 90;

export type ChangesCard = { mode: "pending" | "done"; rows: ChangeRow[] };

/** Queues a ticket for Phil, as the phil label or a pick-up mention does. Already-active items are left alone. */
export type PickUp = (ticket: Ticket) => Promise<{ started: boolean; state: ItemState }>;

/** Why a closed ticket isn't picked up: closed work isn't Phil's to start. */
export function closedRefusal(ticket: Pick<Ticket, "externalKey">): string {
  return `${ticket.externalKey} is closed; I only pick up open tickets.`;
}

type Row = {
  id: string;
  chat_id: string;
  seq: number;
  kind: ChangeKind;
  external_id: string;
  external_key: string;
  url: string | null;
  title: string;
  field: string;
  from_value: string | null;
  to_value: string;
  changes_json: string;
  status: ChangeRow["status"];
  error: string | null;
  claimed_at: number | null;
};

function fromRow(row: Row): ChangeRow {
  const interrupted = row.status === "applying" && (row.claimed_at === null || row.claimed_at <= cutoff());
  return {
    id: row.id,
    kind: row.kind,
    externalId: row.external_id,
    externalKey: row.external_key,
    url: row.url,
    title: row.title,
    field: row.field,
    from: row.from_value,
    to: row.to_value,
    status: interrupted ? "failed" : row.status,
    error: interrupted ? INTERRUPTED : row.error,
  };
}

/**
 * Stores proposed changes as pending rows, in order; `changes[i]` is what `rows[i]` does: the
 * TicketChanges of an update, or a rerun_checks row's RerunChanges. A new row for the same ticket and
 * field replaces (cancels) an older one still waiting (pending, failed or interrupted), so a corrected
 * proposal doesn't leave both on the card.
 */
export async function proposeChanges(
  db: SqlDb,
  chatId: string,
  rows: Omit<ChangeRow, "id" | "status" | "error">[],
  changes: Array<TicketChanges | RerunChanges | ReviseChanges>,
): Promise<ChangeRow[]> {
  if (rows.length !== changes.length) throw new Error("proposeChanges: one set of changes per row");
  const last = await db.first<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM chat_changes WHERE chat_id = ?", [chatId]);
  let seq = last?.seq ?? 0;
  const now = Date.now();
  const stale = cutoff();
  const created: ChangeRow[] = [];
  const statements: { sql: string; params: unknown[] }[] = [];
  rows.forEach((row, i) => {
    const id = crypto.randomUUID();
    statements.push({
      sql: `UPDATE chat_changes SET status = 'cancelled' WHERE chat_id = ? AND external_id = ? AND field = ? AND ${WAITING}`,
      params: [chatId, row.externalId, row.field, stale],
    });
    statements.push({
      sql: `INSERT INTO chat_changes (id, chat_id, seq, kind, external_id, external_key, url, title, field, from_value, to_value,
                                      changes_json, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      params: [
        id,
        chatId,
        ++seq,
        row.kind,
        row.externalId,
        row.externalKey,
        row.url,
        row.title,
        row.field,
        row.from,
        row.to,
        JSON.stringify(changes[i]),
        now,
      ],
    });
    created.push({ ...row, id, status: "pending", error: null });
  });
  await db.batch(statements);
  return created;
}

/**
 * The rows waiting for the user's Apply: pending ones, and failed ones, which Apply retries. A failed
 * row stays on the card with its error until it is applied or cancelled. An interrupted one (applying
 * for INTERRUPTED_MS) is among them, as failed with the INTERRUPTED error: the write is idempotent
 * (a field set, or a pick-up that leaves an active item alone), so Apply may safely run it again.
 */
export async function pendingChanges(db: SqlDb, chatId: string): Promise<ChangeRow[]> {
  const rows = await db.all<Row>(`SELECT * FROM chat_changes WHERE chat_id = ? AND ${WAITING} ORDER BY seq`, [chatId, cutoff()]);
  return rows.map(fromRow);
}

/** Every change in the chat, oldest first, for the prompt's summary of what was proposed and done. */
export async function changesThisChat(db: SqlDb, chatId: string): Promise<ChangeRow[]> {
  const rows = await db.all<Row>("SELECT * FROM chat_changes WHERE chat_id = ? ORDER BY seq", [chatId]);
  return rows.map(fromRow);
}

/**
 * Cancels the given rows of this chat that still wait for Apply (see pendingChanges). Rows of another
 * chat, and rows already applied or cancelled, stay as they are.
 */
export async function cancelRows(db: SqlDb, chatId: string, ids: string[]): Promise<void> {
  const waiting = (await pendingChanges(db, chatId)).filter((r) => ids.includes(r.id));
  if (waiting.length === 0) return;
  const stale = cutoff();
  await db.batch(
    waiting.map((r) => ({
      sql: `UPDATE chat_changes SET status = 'cancelled' WHERE chat_id = ? AND id = ? AND ${WAITING}`,
      params: [chatId, r.id, stale],
    })),
  );
}

/**
 * The card after a turn or a tap. While any row of the chat waits for Apply, it is a pending card with
 * every waiting row, then the given rows that are done (applied ones show their result), so neither an
 * applied change nor the Apply button is hidden. Otherwise a done card with the given rows.
 */
export async function changesCard(db: SqlDb, chatId: string, rows: ChangeRow[]): Promise<ChangesCard> {
  // A copy of a row the caller holds may be stale (a newer proposal cancelled it), so only rows that
  // are settled are taken from it; what waits is read from the table.
  const done = rows.filter((r) => r.status === "applied" || r.status === "cancelled");
  const waiting = await pendingChanges(db, chatId);
  return waiting.length ? { mode: "pending", rows: [...waiting, ...done] } : { mode: "done", rows: done };
}

export type ApplyDeps = {
  db: SqlDb;
  adapter: TicketAdapter;
  pickUp: PickUp;
  chatId: string;
  projectId: string;
  sourceKind: SourceKind;
  // Reruns a PR's checks for rerun_checks rows; null or left out, those rows fail saying so.
  code?: CodeReader | null;
  // Queues revise_pr rows' revisions; left out, those rows fail saying so.
  revise?: Revise;
};

/** A rerun's result as the row shows it: what was rerun, what GitHub wouldn't rerun, what was still running. */
export function rerunSummary(result: RerunResult): string {
  const parts = [result.rerun.length ? `reran ${result.rerun.join(", ")}` : "nothing to rerun"];
  if (result.skipped.length) parts.push(`GitHub won't let Phil rerun ${result.skipped.join(", ")}`);
  if (result.inProgress.length) parts.push(`still running: ${result.inProgress.join(", ")}`);
  return parts.join("; ");
}

/**
 * Applies the given rows of this chat in the order they were proposed and returns them as they now
 * stand. Waiting rows run (pending, failed and interrupted, so Apply again retries a failure); applied,
 * cancelled and freshly claimed rows are left alone. Rows are re-read from the table and each is
 * claimed atomically before its write, so a caller's stale copy, a second Apply at the same time or
 * another chat can't run a row twice. Each success is recorded as a ticket_changed event, against the
 * ticket's item when there is one.
 */
export async function applyRows(deps: ApplyDeps, rows: ChangeRow[]): Promise<ChangeRow[]> {
  if (rows.length === 0) return [];
  const { db } = deps;
  const ids = rows.map((r) => r.id);
  const current: Row[] = [];
  for (let i = 0; i < ids.length; i += IDS_PER_QUERY) {
    const chunk = ids.slice(i, i + IDS_PER_QUERY);
    current.push(
      ...(await db.all<Row>(`SELECT * FROM chat_changes WHERE chat_id = ? AND id IN (${chunk.map(() => "?").join(", ")})`, [deps.chatId, ...chunk])),
    );
  }
  current.sort((a, b) => a.seq - b.seq);
  const out: ChangeRow[] = [];
  const asItStands = async (row: Row) => fromRow((await db.first<Row>("SELECT * FROM chat_changes WHERE id = ?", [row.id])) ?? row);
  for (const row of current) {
    // Claimed before the write, in one status-conditional statement: of two Applies at once only one
    // gets the row, and a Cancel that landed first (or a row applied meanwhile) is never written. The
    // claim marks the row applying, so nothing else can take it while the adapter call runs, and only
    // a finished write marks it applied: a crash in between leaves it applying, and once that claim is
    // INTERRUPTED_MS old the row waits for Apply again.
    const claimedAt = Date.now();
    const claimed = await db.first<{ id: string }>(
      `UPDATE chat_changes SET status = 'applying', error = NULL, claimed_at = ? WHERE id = ? AND ${WAITING} RETURNING id`,
      [claimedAt, row.id, cutoff()],
    );
    if (!claimed) {
      out.push(await asItStands(row));
      continue;
    }
    // The follow-up UPDATEs only touch the row while it still holds this claim: if the adapter call
    // outlived INTERRUPTED_MS and another Apply re-claimed the row, or a Cancel took it, that state wins.
    const ours = "WHERE id = ? AND status = 'applying' AND claimed_at = ? RETURNING id";

    let to = row.to_value;
    try {
      if (row.kind === "pick_up") {
        const result = await deps.pickUp(await deps.adapter.getTicket(row.external_id));
        // Picking up an item that is already active changes nothing; the row says so.
        if (!result.started) to = `already ${result.state}`;
      } else if (row.kind === "rerun_checks") {
        if (!deps.code) throw new Error("The GitHub App isn't installed on this project's repo, so I can't rerun its checks.");
        const { prNumber, which } = JSON.parse(row.changes_json) as RerunChanges;
        to = rerunSummary(await deps.code.rerunChecks(prNumber, which));
      } else if (row.kind === "revise_pr") {
        if (!deps.revise) throw new Error("Revising a pull request isn't available here.");
        const item = await getItemByExternal(db, deps.projectId, deps.sourceKind, row.external_id);
        if (!item) throw new Error(`Phil isn't tracking ${row.external_key}, so there's no pull request of his to revise.`);
        const { prNumber, instruction, emptyCommit } = JSON.parse(row.changes_json) as ReviseChanges;
        const refused = await deps.revise(item, { prNumber, instruction, emptyCommit, chatId: deps.chatId });
        if (refused) throw new Error(refused);
      } else {
        await deps.adapter.updateTicket(row.external_id, JSON.parse(row.changes_json) as TicketChanges);
      }
    } catch (err) {
      // The write may have landed before the error (Linear re-checks scope after updating); the row
      // still reads failed, with the message, and Apply again would retry it.
      const message = err instanceof Error ? err.message : String(err);
      const failed = await db.first(`UPDATE chat_changes SET status = 'failed', error = ? ${ours}`, [message, row.id, claimedAt]);
      out.push(failed ? fromRow({ ...row, status: "failed", error: message }) : await asItStands(row));
      continue;
    }

    // The write is done, so nothing below may mark the row failed (that would invite a second write).
    const applied = await db.first(`UPDATE chat_changes SET status = 'applied', applied_at = ?, to_value = ? ${ours}`, [
      Date.now(),
      to,
      row.id,
      claimedAt,
    ]);
    // No longer ours: the other claim records its own result, and a cancelled row records none.
    if (!applied) {
      out.push(await asItStands(row));
      continue;
    }
    const item = await getItemByExternal(db, deps.projectId, deps.sourceKind, row.external_id);
    await appendEvent(db, item?.id ?? null, "ticket_changed", {
      chatId: deps.chatId,
      externalKey: row.external_key,
      field: row.field,
      from: row.from_value,
      to,
    });
    out.push(fromRow({ ...row, status: "applied", error: null, to_value: to }));
  }
  return out;
}
