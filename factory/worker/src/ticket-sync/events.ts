// What Phil writes to the ticket at each point in a build, as queue rows (db/ticket-updates.ts). Pure: nothing
// here talks to Linear or GitHub, and a build never waits on them. Every key is made from the run (or the
// item and attempt) and the step, so a replayed step adds nothing the second time.
import type { NewUpdate } from "../db/ticket-updates";
import { itemUrl } from "../notify/notifier";
import { type FailureSetting, PHIL_LABELS } from "./mapping";

/** The build starts: the mapped "starts building" status (or its label), and a comment. */
export function buildStartedUpdates(runId: string): NewUpdate[] {
  return [
    { key: `run:${runId}:start:status`, kind: "status", step: "building" },
    { key: `run:${runId}:start:comment`, kind: "comment", body: "Started building." },
  ];
}

/** The run's n-th pause: one comment saying what Phil needs and where to answer. */
export function needsYouUpdates(runId: string, n: number, reason: string, itemId: string): NewUpdate[] {
  return [{ key: `run:${runId}:pause:${n}`, kind: "comment", body: `Phil is waiting on you: ${reason}\n\nAnswer in the factory: ${itemUrl(itemId)}` }];
}

/** The PR opened: the building label goes, the mapped "PR opened" status (or its label) is set, and a comment. */
export function prOpenedUpdates(runId: string, prUrl: string): NewUpdate[] {
  return [
    { key: `run:${runId}:pr:unlabel`, kind: "remove_label", label: PHIL_LABELS.building },
    { key: `run:${runId}:pr:status`, kind: "status", step: "pr_opened" },
    { key: `run:${runId}:pr:comment`, kind: "comment", body: `PR opened: ${prUrl}` },
  ];
}

/** The run failed: what the project's failure setting asks for, and nothing else. */
export function buildFailedUpdates(runId: string, outcome: string, itemId: string, f: FailureSetting): NewUpdate[] {
  const updates: NewUpdate[] = [];
  if (f.status === "previous") updates.push({ key: `run:${runId}:failed:status`, kind: "status", step: "previous" });
  if (f.label) updates.push({ key: `run:${runId}:failed:label`, kind: "add_label", label: PHIL_LABELS.failed });
  if (f.comment) updates.push({ key: `run:${runId}:failed:comment`, kind: "comment", body: `Phil's build failed: ${outcome}\n\nDetails: ${itemUrl(itemId)}` });
  return updates;
}

/** Retry from the factory: the failed label goes, and a comment. `attempt` is the new run's number. */
export function retryUpdates(itemId: string, attempt: number): NewUpdate[] {
  return [
    { key: `item:${itemId}:retry:${attempt}:unlabel`, kind: "remove_label", label: PHIL_LABELS.failed },
    { key: `item:${itemId}:retry:${attempt}:comment`, kind: "comment", body: "Retrying." },
  ];
}
