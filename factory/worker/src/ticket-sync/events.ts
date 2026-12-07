// What Phil writes to the ticket at each point in a build, as queue rows (db/ticket-updates.ts). Pure: nothing
// here talks to Linear or GitHub, and a build never waits on them. Every key is made from the run (or the
// item and attempt) and the step, so a replayed step adds nothing the second time.
import type { NewUpdate } from "../db/ticket-updates";
import { itemUrl } from "../notify/notifier";
import { githubSafe } from "../run/github-pr";
import { type FailureSetting, PHIL_LABELS, STEP_LABELS } from "./mapping";

// The label that has Phil pick a ticket up.
const TRIGGER_LABEL = "phil";

const TICKET_TEXT_CHARS = 500;
// Shapes of credentials that could turn up in error text or model output.
const SECRETS: [RegExp, string][] = [
  [/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})/g, "[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{10,}/g, "[redacted]"],
  [/\blin_(?:api|oauth)_[A-Za-z0-9]{10,}/g, "[redacted]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "[redacted]"],
  // Credentials in a URL: https://user:secret@host, https://x-access-token:TOKEN@host
  // (The scheme's length is bounded: unbounded, a long run of scheme characters made this quadratic.)
  [/(\b[a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@"],
];

/**
 * Free text (a model's question, an error) made fit for a ticket comment, which may be public: token-shaped
 * strings redacted, no @mention or closing keyword (as for the PR body), and at most 500 characters.
 */
export function ticketSafe(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRETS) out = out.replace(pattern, replacement);
  out = githubSafe(out);
  return out.length > TICKET_TEXT_CHARS ? `${out.slice(0, TICKET_TEXT_CHARS - 1)}…` : out;
}

/**
 * The build starts: the PR and failed labels a former attempt left go, then the mapped "starts building"
 * status (or its label), and a comment.
 */
export function buildStartedUpdates(runId: string): NewUpdate[] {
  return [
    ...[PHIL_LABELS.pr, PHIL_LABELS.failed].map((label): NewUpdate => ({ key: `run:${runId}:start:unlabel:${label}`, kind: "remove_label", label })),
    { key: `run:${runId}:start:status`, kind: "status", step: "building" },
    { key: `run:${runId}:start:comment`, kind: "comment", body: "Started building." },
  ];
}

/** The run's n-th pause: one comment saying what Phil needs and where to answer. */
export function needsYouUpdates(runId: string, n: number, reason: string, itemId: string): NewUpdate[] {
  return [{ key: `run:${runId}:pause:${n}`, kind: "comment", body: `Phil is waiting on you: ${ticketSafe(reason)}\n\nAnswer in the factory: ${itemUrl(itemId)}` }];
}

/** The PR opened: the building label goes, the mapped "PR opened" status (or its label) is set, and a comment. */
export function prOpenedUpdates(runId: string, prUrl: string): NewUpdate[] {
  return [
    { key: `run:${runId}:pr:unlabel`, kind: "remove_label", label: PHIL_LABELS.building },
    { key: `run:${runId}:pr:status`, kind: "status", step: "pr_opened" },
    { key: `run:${runId}:pr:comment`, kind: "comment", body: `PR opened: ${prUrl}` },
  ];
}

/** The run failed: the building label goes (the build ended), then what the project's failure setting asks for. */
export function buildFailedUpdates(runId: string, outcome: string, itemId: string, f: FailureSetting): NewUpdate[] {
  const updates: NewUpdate[] = [{ key: `run:${runId}:failed:unlabel:${PHIL_LABELS.building}`, kind: "remove_label", label: PHIL_LABELS.building }];
  if (f.status === "previous") updates.push({ key: `run:${runId}:failed:status`, kind: "status", step: "previous" });
  if (f.label) updates.push({ key: `run:${runId}:failed:label`, kind: "add_label", label: PHIL_LABELS.failed });
  if (f.comment) updates.push({ key: `run:${runId}:failed:comment`, kind: "comment", body: `Phil's build failed: ${ticketSafe(outcome)}\n\nDetails: ${itemUrl(itemId)}` });
  return updates;
}

/**
 * Retry from the factory: the failed label goes, and a comment. `retryId` is one per Retry request (a Retry
 * stopped before its attempt started, then retried, is a new one: its comment must post too).
 */
export function retryUpdates(itemId: string, retryId: string): NewUpdate[] {
  return [
    { key: `item:${itemId}:retry:${retryId}:unlabel`, kind: "remove_label", label: PHIL_LABELS.failed },
    { key: `item:${itemId}:retry:${retryId}:comment`, kind: "comment", body: "Retrying." },
  ];
}

/**
 * A revision of the item's open PR was queued from a chat: one comment with the instruction's first line.
 * The status and labels stay as they are. `revisionId` is one per queued revision.
 */
export function revisionQueuedUpdates(itemId: string, revisionId: string, instruction: string): NewUpdate[] {
  // The sentence ends with its own full stop, so the line's is dropped.
  const firstLine = (instruction.trim().split("\n")[0] ?? "").trim().replace(/\.+$/, "");
  return [{ key: `item:${itemId}:revision:${revisionId}:comment`, kind: "comment", body: `Revising the pull request: ${ticketSafe(firstLine)}.` }];
}

/** A revision still waiting for the slot was stopped: one comment; the status and labels stay. Keyed by the stop. */
export function revisionStoppedUpdates(itemId: string, stopId: string): NewUpdate[] {
  return [{ key: `item:${itemId}:revision-stop:${stopId}:comment`, kind: "comment", body: "Revision stopped." }];
}

/**
 * A revision run ended: one comment (revisionEndComment's), made fit for the ticket; the status and labels
 * stay. Keyed by the run, so an ending reported again adds nothing.
 */
export function revisionEndedUpdates(itemId: string, runId: string, comment: string): NewUpdate[] {
  return [{ key: `item:${itemId}:revision-end:${runId}:comment`, kind: "comment", body: ticketSafe(comment) }];
}

/** The first line of a revision's instruction, for a comment. */
export function instructionLine(instruction: string): string {
  return (instruction.trim().split("\n")[0] ?? "").trim();
}

/** What a pushed revision says, on the PR and the ticket: "Pushed <short sha>: <instruction, first line>". */
export function revisionPushedText(sha: string, instruction: string): string {
  return `Pushed ${sha.slice(0, 7)}: ${instructionLine(instruction)}`;
}

/**
 * The ticket ended Phil's work (closed, or the phil label removed): the building and PR labels go, then the
 * comment. Keyed by the webhook's delivery, so a redelivery adds nothing.
 */
export function ticketEndedUpdates(itemId: string, deliveryId: string, comment: string): NewUpdate[] {
  const key = `event:${deliveryId}`;
  return [
    { key: `${key}:unlabel:${PHIL_LABELS.building}`, kind: "remove_label", label: PHIL_LABELS.building },
    { key: `${key}:unlabel:${PHIL_LABELS.pr}`, kind: "remove_label", label: PHIL_LABELS.pr },
    { key: `${key}:comment`, kind: "comment", body: comment },
  ];
}

/**
 * Stop work: the chosen status (when one is to be written; delivered without compare-and-set), Phil's step
 * labels removed, the phil label removed too unless the item stays in Phil's queue, and the comment (a
 * user's reason is posted as written). `stopId` makes the keys: one per stop.
 */
export function stopUpdates(
  itemId: string,
  stopId: string,
  s: { comment: string; statusId: string | null; writeStatus: boolean; keepInQueue: boolean },
): NewUpdate[] {
  const key = `item:${itemId}:stop:${stopId}`;
  const labels = s.keepInQueue ? STEP_LABELS : [...STEP_LABELS, TRIGGER_LABEL];
  return [
    ...(s.writeStatus && s.statusId ? [{ key: `${key}:status`, kind: "status", step: "chosen", statusId: s.statusId } satisfies NewUpdate] : []),
    ...labels.map((label): NewUpdate => ({ key: `${key}:unlabel:${label}`, kind: "remove_label", label })),
    { key: `${key}:comment`, kind: "comment", body: s.comment },
  ];
}
