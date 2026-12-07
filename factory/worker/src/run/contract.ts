// What the project and a run's agent (RunAgent) say to each other, in a module of its own so neither
// side imports the other's Durable Object to get at it.
import type { RunStatus } from "../db/repo";

// A run that hasn't ended: it may be building, waiting (on the user, its budget or the slot) or held.
export const LIVE_STATUSES: ReadonlySet<RunStatus> = new Set(["queued", "running", "needs_you", "held"]);
// A run that has ended: nothing more happens to it.
export const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(["failed", "stopped", "pr_open"]);

/**
 * Why a run is stopped.
 * - user: the user pressed Stop (the item ends `stopped`)
 * - closed, unlabeled: the ticket was closed or lost the phil label (the project drops the item)
 * - retry: a new attempt replaces it (the item is the new attempt's)
 * - dropped: its item was dropped or is no longer building, so it must not go on
 */
export type StopReason = "user" | "closed" | "unlabeled" | "retry" | "dropped";

export const STOP_OUTCOMES: Record<StopReason, string> = {
  user: "Stopped by you",
  closed: "Ticket closed",
  unlabeled: "Label removed",
  retry: "Replaced by a new attempt",
  dropped: "The item was dropped",
};

/**
 * What a run is started with beyond its id. A revision run (kind `revision`) gets what the chat asked
 * for: the instruction for the development agent, and whether to push only an empty commit (to retrigger
 * CI) instead of launching the agent. A build gets nothing.
 */
export type RunStartInput = { revision?: { instruction: string; emptyCommit: boolean } };

/**
 * How a request to a run went. A refusal ("This run isn't waiting for an answer") is the user's to
 * read; anything the agent throws instead is a fault (unreachable, a bug).
 */
export type RunReply = { ok: true } | { ok: false; refused: string };

export const ACCEPTED: RunReply = { ok: true };

export function refused(reason: string): RunReply {
  return { ok: false, refused: reason };
}
