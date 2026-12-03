// The project's build slot: at most one run actively building per project, that is with status
// `running`. A run paused on a question, on its budget or for a paused project holds no slot (its
// sandbox sleeps), and nor does a queued one. The ProjectAgent calls these on its serial chain; the
// RunAgent (one per run) does the building and calls the project's runFinished when it gives the slot up.
//
// pumpBuilds fills a free slot: first a queued run (answered, budget raised or released, oldest
// first; also a run whose agent couldn't be reached to start it), else the oldest item queued to build,
// as a new run. A paused project starts nothing.
//
// Errors from a RunAgent never break the serial chain: the ticket's events and the pump log them and
// carry on. What the user asks for (build, retry, answer, nudge, stop, budget) gets a BuildResult the
// API turns into a status.
import {
  type Item,
  type Project,
  type Run,
  type RunStatus,
  activeRun,
  appendEvent,
  buildBudget,
  createRun,
  getItem,
  getProject,
  latestRun,
  listProjectRuns,
  listRuns,
  nextQueuedItem,
  setItem,
  updateRun,
} from "./db/repo";
import type { SqlDb } from "./db/sql";
import type { Note } from "./judge/judge";
import { describeError } from "./model/client";
import type { PrClient } from "./run/github-pr";
import { STOP_OUTCOMES, type StopReason } from "./run/run-agent";
import { branchFor } from "./run/steps";

/** What the project asks of a run's agent (the RunAgent's RPCs). */
export interface RunAgentStub {
  start(runId: string): Promise<void>;
  answer(text: string): Promise<void>;
  nudge(text: string, from: Note["from"]): Promise<void>;
  stop(reason: StopReason): Promise<void>;
  raiseBudget(usd: number): Promise<void>;
  hold(): Promise<void>;
  release(): Promise<void>;
}

/** How a request about an item's build went. `error` is shown to the user. */
export type BuildResult = { ok: true } | { ok: false; status: 404 | 409 | 502; error: string };

export type BuildDeps = {
  db: SqlDb;
  now: () => number;
  runAgent: (runId: string) => RunAgentStub;
  github: () => PrClient;
  // The ProjectAgent's storage: a retry's note waits here until its run has started.
  storage: DurableObjectStorage;
};

// A run that hasn't ended: it may be building, waiting (on the user, its budget or the slot) or held.
const LIVE: ReadonlySet<RunStatus> = new Set(["queued", "running", "needs_you", "held"]);
// Ticket text is untrusted: what reaches the agent from the ticket is kept short.
export const TICKET_NUDGE_CHARS = 500;
// New runs one pump may try to start when their agents can't be reached; the rest wait for the next pump.
const MAX_NEW_RUNS_PER_PUMP = 3;

const retryNoteKey = (itemId: string) => `retryNote:${itemId}`;

function ok(): BuildResult {
  return { ok: true };
}

function refuse(status: 404 | 409 | 502, error: string): BuildResult {
  return { ok: false, status, error };
}

// For Phil's developers.
function logFailure(event: string, detail: Record<string, unknown>, err: unknown): void {
  console.error(event, { ...detail, error: describeError(err) });
}

// ---------- The slot ----------

/** Fills the project's build slot if it is free and the project isn't paused. */
export async function pumpBuilds(d: BuildDeps, projectId: string): Promise<void> {
  const project = await getProject(d.db, projectId);
  if (!project || project.status === "paused") return;
  if (await activeRun(d.db, projectId)) return;
  for (const run of await listProjectRuns(d.db, projectId, ["queued"])) {
    if (await startRun(d, run)) return;
  }
  for (let i = 0; i < MAX_NEW_RUNS_PER_PUMP; i++) {
    const item = await nextQueuedItem(d.db, projectId);
    if (!item) return;
    if (await startRun(d, await newRun(d, project, item))) return;
  }
}

// Starts (or resumes) a run; true once the project has a run building. A run's first start delivers
// the note its retry carried.
async function startRun(d: BuildDeps, run: Run): Promise<boolean> {
  try {
    await d.runAgent(run.id).start(run.id);
  } catch (err) {
    // The run stays queued; the next pump tries it again.
    logFailure("build.start_failed", { runId: run.id }, err);
    return (await activeRun(d.db, run.projectId)) !== null;
  }
  if (run.startedAt === null) {
    try {
      await deliverRetryNote(d, run);
    } catch (err) {
      logFailure("build.retry_note_failed", { runId: run.id }, err);
    }
  }
  return (await activeRun(d.db, run.projectId)) !== null;
}

async function deliverRetryNote(d: BuildDeps, run: Run): Promise<void> {
  const note = await d.storage.get<string>(retryNoteKey(run.itemId));
  if (note === undefined) return;
  await d.runAgent(run.id).nudge(note, "user");
  await d.storage.delete(retryNoteKey(run.itemId));
}

// The item's next attempt. Its branch is phil/<key>, or phil/<key>-<attempt> once an earlier attempt
// pushed (the RunAgent adds a further suffix if GitHub already has the branch).
async function newRun(d: BuildDeps, project: Project, item: Item): Promise<Run> {
  const earlier = await listRuns(d.db, item.id);
  const attempt = (earlier.at(-1)?.attempt ?? 0) + 1;
  const pushed = earlier.some((r) => r.branchPushed || r.prNumber !== null);
  const base = branchFor(item.externalKey);
  const run = await createRun(d.db, item, { attempt, budgetUsd: buildBudget(project), branch: pushed ? `${base}-${attempt}` : base });
  await setItem(d.db, item.id, { state: "building", buildQueuedAt: null });
  await appendEvent(d.db, item.id, "build_started", { runId: run.id, attempt });
  return run;
}

/** Queues an item that just became ready (it keeps its place if it was queued already). */
export async function queueBuild(d: BuildDeps, item: Item): Promise<void> {
  await setItem(d.db, item.id, { buildQueuedAt: item.buildQueuedAt ?? d.now() });
}

// ---------- What the user asks for ----------

/** Start build: queues a ready item (one that was ready before builds started on their own). */
export async function requestBuild(d: BuildDeps, projectId: string, itemId: string): Promise<BuildResult> {
  const item = await getItem(d.db, itemId);
  if (!item || item.projectId !== projectId) return refuse(404, "No such item");
  if (item.state !== "ready") return refuse(409, "Only a ready item can be built");
  await queueBuild(d, item);
  await pumpBuilds(d, projectId);
  return ok();
}

/**
 * Retry: a new attempt, queued like a ready item. Allowed for a failed or stopped item, one whose run
 * waits on its budget (that run is stopped, replaced by the new attempt), and one whose pull request
 * was closed without merging. The note, if any, is the new run's first nudge.
 */
export async function retryBuild(d: BuildDeps, projectId: string, itemId: string, note: string | null): Promise<BuildResult> {
  const item = await getItem(d.db, itemId);
  if (!item || item.projectId !== projectId) return refuse(404, "No such item");
  const latest = await latestRun(d.db, item.id);
  const budgetPaused = latest?.status === "needs_you" && latest.questionKind === "budget";
  if (item.state === "pr_open") {
    const refused = await refusePrRetry(d, projectId, latest);
    if (refused) return refused;
  } else if (item.state !== "failed" && item.state !== "stopped" && !budgetPaused) {
    return refuse(409, "Only a failed or stopped build, one waiting on its budget, or a closed pull request can be retried");
  }
  if (budgetPaused && latest) {
    try {
      await d.runAgent(latest.id).stop("retry");
    } catch (err) {
      logFailure("build.retry_stop_failed", { runId: latest.id }, err);
      return refuse(502, "Phil couldn't stop the build waiting on its budget. Try again.");
    }
  }
  await setItem(d.db, item.id, { state: "ready", buildQueuedAt: d.now() });
  if (note) await d.storage.put(retryNoteKey(item.id), note);
  else await d.storage.delete(retryNoteKey(item.id));
  await appendEvent(d.db, item.id, "retry_requested", { note });
  await pumpBuilds(d, projectId);
  return ok();
}

// A pr_open item is retried only once its pull request was closed without merging.
async function refusePrRetry(d: BuildDeps, projectId: string, latest: Run | null): Promise<BuildResult | null> {
  const project = await getProject(d.db, projectId);
  if (!project) return refuse(404, "No such project");
  if (!latest || latest.prNumber === null) return refuse(409, "This item has no pull request");
  let pr: { state: "open" | "closed"; merged: boolean };
  try {
    pr = await d.github().getPullRequest(project.repo, latest.prNumber);
  } catch (err) {
    logFailure("build.pr_lookup_failed", { runId: latest.id }, err);
    return refuse(502, "Phil couldn't check the pull request on GitHub. Try again.");
  }
  if (pr.state !== "closed" || pr.merged) return refuse(409, "Only a pull request closed without merging can be retried");
  return null;
}

/** The answer to the item's run's question; the run resumes when the slot is free. */
export function answerRun(d: BuildDeps, projectId: string, itemId: string, text: string): Promise<BuildResult> {
  return callRun(d, projectId, itemId, (agent) => agent.answer(text), true);
}

/** The user's direction for the item's run, delivered at its next round. */
export function nudgeRun(d: BuildDeps, projectId: string, itemId: string, text: string): Promise<BuildResult> {
  return callRun(d, projectId, itemId, (agent) => agent.nudge(text, "user"), false);
}

/** Raises the budget of the item's run paused on it; the run resumes when the slot is free. */
export function raiseRunBudget(d: BuildDeps, projectId: string, itemId: string, usd: number): Promise<BuildResult> {
  return callRun(d, projectId, itemId, (agent) => agent.raiseBudget(usd), true);
}

/** Stops the item's run, running or paused. A running one frees the slot when it has finished up. */
export async function stopRun(d: BuildDeps, projectId: string, itemId: string): Promise<BuildResult> {
  const found = await liveRun(d, projectId, itemId);
  if ("refused" in found) return found.refused;
  try {
    await stopLiveRun(d, found.run, "user");
  } catch (err) {
    return refuse(409, errorText(err));
  }
  return ok();
}

// Calls the RunAgent of the item's live run. Its refusals ("This run isn't waiting for an answer") are
// the user's to read, so they come back as a 409.
async function callRun(
  d: BuildDeps,
  projectId: string,
  itemId: string,
  call: (agent: RunAgentStub) => Promise<void>,
  pump: boolean,
): Promise<BuildResult> {
  const found = await liveRun(d, projectId, itemId);
  if ("refused" in found) return found.refused;
  try {
    await call(d.runAgent(found.run.id));
  } catch (err) {
    return refuse(409, errorText(err));
  }
  if (pump) await pumpBuilds(d, projectId);
  return ok();
}

async function liveRun(d: BuildDeps, projectId: string, itemId: string): Promise<{ run: Run } | { refused: BuildResult }> {
  const item = await getItem(d.db, itemId);
  if (!item || item.projectId !== projectId) return { refused: refuse(404, "No such item") };
  const run = await latestRun(d.db, item.id);
  if (!run || !LIVE.has(run.status)) return { refused: refuse(409, "This item has no build in progress") };
  return { run };
}

// A run whose agent never started (its start failed) has nothing to stop: it is ended here, so no
// pump starts it later. Any other run is stopped by its agent.
async function stopLiveRun(d: BuildDeps, run: Run, reason: StopReason): Promise<void> {
  if (run.startedAt === null) {
    await updateRun(d.db, run.id, { status: "stopped", outcome: STOP_OUTCOMES[reason], endedAt: d.now() });
    if (reason === "user") await setItem(d.db, run.itemId, { state: "stopped" });
    return;
  }
  await d.runAgent(run.id).stop(reason);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------- The ticket, during a build ----------

/** The ticket was closed or lost the phil label: the item's run stops, pushing nothing. */
export async function stopForTicket(d: BuildDeps, item: Item, reason: "closed" | "unlabeled"): Promise<void> {
  const run = await latestRun(d.db, item.id);
  if (!run || !LIVE.has(run.status)) return;
  try {
    await stopLiveRun(d, run, reason);
  } catch (err) {
    logFailure("build.ticket_stop_failed", { runId: run.id, reason }, err);
  }
}

/** A ticket edit or comment reaches the item's run at its next round, marked as from the ticket. */
export async function nudgeFromTicket(d: BuildDeps, item: Item, text: string): Promise<void> {
  const run = await latestRun(d.db, item.id);
  if (!run || !LIVE.has(run.status)) return;
  try {
    await d.runAgent(run.id).nudge(text.slice(0, TICKET_NUDGE_CHARS), "ticket");
  } catch (err) {
    logFailure("build.ticket_nudge_failed", { runId: run.id }, err);
  }
}

// ---------- Pausing ----------

/** The project was paused: a running build holds at its next round boundary. */
export async function holdBuilds(d: BuildDeps, projectId: string): Promise<void> {
  for (const run of await listProjectRuns(d.db, projectId, ["running"])) {
    try {
      await d.runAgent(run.id).hold();
    } catch (err) {
      logFailure("build.hold_failed", { runId: run.id }, err);
    }
  }
}

/** The project was resumed: held runs are queued again (a hold not yet taken is dropped), and the slot filled. */
export async function releaseBuilds(d: BuildDeps, projectId: string): Promise<void> {
  for (const run of await listProjectRuns(d.db, projectId, ["held", "running"])) {
    try {
      await d.runAgent(run.id).release();
    } catch (err) {
      logFailure("build.release_failed", { runId: run.id }, err);
    }
  }
  await pumpBuilds(d, projectId);
}
