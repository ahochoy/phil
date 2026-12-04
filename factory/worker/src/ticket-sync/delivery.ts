// Delivers the ticket_updates queue to the ticket system: in order per ticket, statuses by compare-and-set,
// retrying with backoff and giving up on an update after MAX_ATTEMPTS (or at once on an error that can't
// succeed). Runs only on the ProjectAgent's serial chain, which makes it the queue's single deliverer
// (markFailed's read-then-write depends on that).
import { type Item, type Project, appendEvent, getItem, setItem } from "../db/repo";
import type { SqlDb } from "../db/sql";
import { type StatusStep, type TicketUpdate, dueUpdates, enqueueTicketUpdates, markDelivered, markFailed, markRetry } from "../db/ticket-updates";
import type { NotifyEvent } from "../notify/notifier";
import { ChangeRefusedError, type TicketAdapter, type TicketStatus, isRetryable } from "../tickets/types";
import { PHIL_LABELS, type TicketSyncSettings, resolveTicketSync } from "./mapping";

export type DeliveryDeps = {
  db: SqlDb;
  project: Project;
  adapter(): Promise<TicketAdapter>;
  // The team's statuses (cached by the caller).
  statuses(): Promise<TicketStatus[]>;
  now(): number;
  notify(e: NotifyEvent): Promise<unknown>;
};

// Waits after the 1st, 2nd, 3rd and 4th failed try; every later one waits an hour.
const RETRY_DELAYS_MIN = [1, 5, 15, 60];
const HOURLY_MIN = 60;
/** An update still failing on its 27th try (about 24 hours in) is given up. */
export const MAX_ATTEMPTS = 27;
// A comment posted this long before its update was made can't be the update's own (clock skew allowance).
const COMMENT_LOOKBACK_MS = 60_000;
const ERROR_CHARS = 500;

/** How long to wait after a failed try, given how many tries had failed before it. */
export function retryDelayMs(attempts: number): number {
  return (RETRY_DELAYS_MIN[attempts] ?? HOURLY_MIN) * 60_000;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, ERROR_CHARS);
}

/**
 * Delivers up to `limit` due updates. A ticket's next update becomes due as soon as the one before it is
 * settled, so this keeps reading the queue until nothing new is due. Never throws for one update's
 * failure: it is retried later or set aside (and the user told once per failure episode).
 */
export async function deliverDue(d: DeliveryDeps, limit = 25): Promise<void> {
  let adapter: Promise<TicketAdapter> | undefined;
  const getAdapter = () => (adapter ??= d.adapter());
  const seen = new Set<string>();
  while (seen.size < limit) {
    const due = (await dueUpdates(d.db, d.project.id, d.now(), limit - seen.size)).filter((u) => !seen.has(u.id));
    if (due.length === 0) return;
    for (const update of due) {
      seen.add(update.id);
      try {
        await deliverOne(d, await getAdapter(), update);
        await markDelivered(d.db, update.id, d.now());
      } catch (err) {
        await settleFailure(d, update, err).catch((inner) => {
          // The database, most likely: the row stays pending and due, and the next alarm tries it again.
          console.error("ticket_sync.settle_failed", { updateId: update.id, error: errorText(inner) });
        });
      }
    }
  }
}

async function settleFailure(d: DeliveryDeps, update: TicketUpdate, err: unknown): Promise<void> {
  const attempts = update.attempts + 1;
  const error = errorText(err);
  if (isRetryable(err) && attempts < MAX_ATTEMPTS) {
    await markRetry(d.db, update.id, { attempts, nextAttemptAt: d.now() + retryDelayMs(update.attempts), error });
    return;
  }
  const { firstFailure } = await markFailed(d.db, update.id, { attempts, error });
  if (!firstFailure) return;
  const item = await getItem(d.db, update.itemId);
  try {
    await d.notify({
      kind: "ticket_sync_failed",
      itemId: update.itemId,
      title: item?.title ?? update.ticketId,
      ticketKey: item?.externalKey ?? update.ticketId,
      updateId: update.id,
      // When this try was due: the same for a replay of this failure, later after a Retry sync.
      episode: update.nextAttemptAt,
      error,
    });
  } catch (notifyErr) {
    console.error("ticket_sync.notify_failed", { updateId: update.id, error: errorText(notifyErr) });
  }
}

async function deliverOne(d: DeliveryDeps, adapter: TicketAdapter, update: TicketUpdate): Promise<void> {
  switch (update.kind) {
    case "status":
      return deliverStatus(d, adapter, update);
    case "add_label":
      return adapter.addLabel(update.ticketId, update.label);
    case "remove_label":
      return adapter.removeLabel(update.ticketId, update.label);
    case "comment":
      return deliverComment(d, adapter, update);
  }
}

// A comment carries its key, so a try after one whose answer was lost finds the one already posted.
// Either way the comment's id is recorded: the webhook loop guard reads it.
async function deliverComment(d: DeliveryDeps, adapter: TicketAdapter, update: TicketUpdate & { kind: "comment" }): Promise<void> {
  // Looked for before every post, the first try included: the isolate can go away after a post lands
  // and before the row is settled, leaving attempts at 0.
  const found = await adapter.hasComment(update.ticketId, update.key, update.createdAt - COMMENT_LOOKBACK_MS);
  if (found) {
    await appendEvent(d.db, update.itemId, "comment_posted", { commentId: found.id });
    return;
  }
  const { id } = await adapter.postComment(update.ticketId, update.body, { key: update.key });
  await appendEvent(d.db, update.itemId, "comment_posted", { commentId: id });
}

// The item state a forward step belongs to: once the item has left it (stopped, dropped, failed, merged),
// the step is out of date and writes nothing.
const FORWARD_STATE: Partial<Record<StatusStep, Item["state"]>> = { building: "building", pr_opened: "pr_open" };

// A status step, by compare-and-set: the ticket is written only while it sits where Phil left it (or, on
// Phil's first move of it, building or PR opened, wherever it was). Stop's chosen status and PR merged are
// written regardless, PR merged unless the ticket is already completed. A ticket someone moved elsewhere is
// left there, with a comment saying so, and the update counts as delivered. A forward step (building, PR
// opened) whose item has moved on is delivered as nothing.
async function deliverStatus(d: DeliveryDeps, adapter: TicketAdapter, update: TicketUpdate & { kind: "status" }): Promise<void> {
  const item = await getItem(d.db, update.itemId);
  if (!item) throw new ChangeRefusedError("The item for this ticket is gone.");
  const forward = FORWARD_STATE[update.step];
  if (forward !== undefined && item.state !== forward) return;
  const statuses = await d.statuses();
  const { settings } = resolveTicketSync(d.project, statuses);
  const target = targetOf(update, settings, item);
  if (target === null) {
    if (update.step === "building") await adapter.addLabel(update.ticketId, PHIL_LABELS.building);
    if (update.step === "pr_opened") await adapter.addLabel(update.ticketId, PHIL_LABELS.pr);
    return;
  }
  const current = await adapter.getStatus(update.ticketId);
  // Phil hasn't moved this ticket yet (its building status may never have gone out, superseded by PR
  // opened, or building may be label-only): the move is made from wherever the ticket is, recorded first.
  const first = forward !== undefined && item.ticketStatusBefore === null;
  if (first) await setItem(d.db, item.id, { ticketStatusBefore: current.id });
  const write = async () => {
    await adapter.setStatus(update.ticketId, target);
    await setItem(d.db, item.id, { lastWrittenStatus: target });
  };
  if (current.id === target) {
    await setItem(d.db, item.id, { lastWrittenStatus: target });
  } else if (update.step === "chosen" || first) {
    await write();
  } else if (update.step === "pr_merged") {
    if (current.type !== "completed") await write();
  } else if (current.id === (item.lastWrittenStatus ?? item.ticketStatusBefore)) {
    await write();
  } else {
    const targetName = statuses.find((s) => s.id === target)?.name ?? target;
    // A row of its own, behind this one: INSERT OR IGNORE on the key, so a repeat of this update adds nothing.
    await enqueueTicketUpdates(
      d.db,
      item,
      [{ key: `${update.key}:refused`, kind: "comment", body: `Didn't move this ticket to ${targetName} because it was moved to ${current.name}.` }],
      d.now(),
    );
  }
}

function targetOf(update: TicketUpdate & { kind: "status" }, settings: TicketSyncSettings, item: Item): string | null {
  switch (update.step) {
    case "building":
      return settings.building;
    case "pr_opened":
      return settings.prOpened;
    case "pr_merged":
      return settings.prMerged;
    case "previous":
      return item.ticketStatusBefore;
    case "chosen":
      return update.statusId ?? null;
  }
}
