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
export type RunStartInput = { revision?: Revision };

/**
 * What a revision run does: the development agent's instruction, or only an empty commit (to retrigger
 * CI). `chatId` is the chat that asked, carried with the run so its ending can name it however often it
 * is reported.
 */
export type Revision = { instruction: string; emptyCommit: boolean; chatId: string };

/**
 * How a revision run ended, as the RunAgent tells the project (runFinished) once the ending is applied:
 * - pushed: a commit went onto the PR's branch (`sha`; `summary` is the development agent's own last
 *   words, untrusted, absent for an empty commit)
 * - no_changes: the agent found nothing to change; nothing was pushed
 * - failed, stopped: `reason` is the run's outcome
 * `chatId` is the chat that asked (from the run's start), so a report sent again still names it after
 * the project has forgotten the request.
 */
export type RevisionEnded = {
  runId: string;
  itemId: string;
  attempt: number;
  prNumber: number;
  instruction: string;
  chatId: string;
  outcome: "pushed" | "no_changes" | "failed" | "stopped";
  sha?: string;
  reason?: string;
  summary?: string;
};

/**
 * How a request to a run went. A refusal ("This run isn't waiting for an answer") is the user's to
 * read; anything the agent throws instead is a fault (unreachable, a bug).
 */
export type RunReply = { ok: true } | { ok: false; refused: string };

export const ACCEPTED: RunReply = { ok: true };

export function refused(reason: string): RunReply {
  return { ok: false, refused: reason };
}
