// The project's build slot: at most one run actively building per project, that is with status
// `running`. A run paused on a question, on its budget or for a paused project holds no slot (its
// sandbox sleeps), and nor does a queued one. The ProjectAgent calls these on its serial chain; the
// RunAgent (one per run) does the building and calls the project's runFinished when it gives the slot up.
//
// pumpBuilds, in order:
//   1. retries stops that couldn't reach their run (see "Failing closed" below)
//   2. unless the project is paused or a stop is still pending: queues again the runs the factory budget
//      paused, if a build's estimate fits (canStart; a refusal lists the project with the Ledger again).
//      Every pump does this, so a pause written after the Ledger's release still resumes.
//   3. fills a free slot, unless the project is paused or a stop is still pending: first a queued run (answered, budget raised or
//      released, oldest first; also a run whose agent couldn't be reached to start it), else the oldest
//      item queued to build, as a new run. A queued run whose item is no longer building is ended, not
//      started. The first start that fails ends the pump there (no more items turned into runs).
//      Before each start the factory's Ledger is asked whether a build's estimate fits (canStart). If it
//      doesn't, nothing starts and the item records `budget_wait` (once: not again while that is its
//      latest event); the Ledger calls the project back (budgetReleased) when the budget frees.
//   4. delivers retry notes not yet delivered to their started run
// Anything that failed, a Ledger that couldn't be asked included, asks the ProjectAgent for another pump
// later (retryLater, with backoff); a pump with nothing failing clears that (settled). A budget wait is
// not a failure.
//
// Failing closed: a stop that can't reach its run (closed ticket, Stop, a dropped item) ends the run
// in the database at once, which the RunAgent sees before it pushes or opens a PR, and the stop is
// retried on later pumps so its sandbox goes too.
//
// Errors from a RunAgent never break the serial chain. What the user asks for (build, retry, answer,
// nudge, stop, budget) gets a BuildResult: a run's refusal is a 409, a run agent that can't be reached
// a 502.
import {
  type Item,
  type Project,
  type Run,
  WORKING_STATES,
  activeRun,
  appendEvent,
  appendRunEvent,
  buildBudget,
  createRun,
  eventStatement,
  getItem,
  getProject,
  latestRun,
  listProjectRuns,
  listRuns,
  nextQueuedItem,
  setItem,
  setItemStateFrom,
  setItemStateUnlessDropped,
  updateRun,
} from "./db/repo";
import { refusalText } from "./budget/hold";
import type { LedgerPort, Refusal } from "./budget/ledger";
import { averageBuildCostUsd } from "./db/budget";
import type { SqlDb } from "./db/sql";
import { type NewUpdate, enqueueStatements, enqueueTicketUpdates, supersedeForwardStatusesStatement } from "./db/ticket-updates";
import {
  retryUpdates,
  revisionEndedUpdates,
  revisionPushedText,
  revisionQueuedUpdates,
  revisionStoppedUpdates,
  stopUpdates,
} from "./ticket-sync/events";
import type { Note } from "./judge/judge";
import { describeError } from "./model/client";
import {
  LIVE_STATUSES,
  type RevisionEnded,
  type RunReply,
  type RunStartInput,
  STOP_OUTCOMES,
  type StopReason,
  revisionStoppedByPr,
} from "./run/contract";
import type { PrClient } from "./run/github-pr";
import { branchFor } from "./run/steps";

/** What the project asks of a run's agent (the RunAgent's RPCs). Refusals come back as replies. */
export interface RunAgentStub {
  // A revision run is started with its revision; a build with nothing more.
  start(runId: string, input?: RunStartInput): Promise<void>;
  answer(text: string): Promise<RunReply>;
  nudge(text: string, from: Note["from"]): Promise<RunReply>;
  stop(reason: StopReason): Promise<void>;
  raiseBudget(usd: number): Promise<RunReply>;
  resumeFromFactoryBudget(): Promise<RunReply>;
  hold(): Promise<RunReply>;
  release(): Promise<void>;
}

/** How a request about an item's build went. `error` is shown to the user. */
export type BuildResult = { ok: true } | { ok: false; status: 404 | 409 | 502; error: string };

export type BuildDeps = {
  db: SqlDb;
  now: () => number;
  runAgent: (runId: string) => RunAgentStub;
  github: () => PrClient;
  // The ProjectAgent's storage: retry notes and stops waiting to be delivered.
  storage: DurableObjectStorage;
  // The factory's budget, asked before a build starts.
  ledger: LedgerPort;
  // Something failed: pump again later (the ProjectAgent's alarm, with backoff).
  retryLater: () => Promise<void>;
  // Nothing failed: no pump is due for a retry.
  settled: () => Promise<void>;
  // Delivers the project's due ticket updates now (the ProjectAgent's delivery; never throws).
  deliverTicketUpdates: (projectId: string) => Promise<void>;
  // A revision run ended here, without its RunAgent (stopped before it started): handled as the RunAgent's
  // own report of the ending would be (the ProjectAgent's runFinished: endRevision and the chat report).
  // Left out, only endRevision runs.
  revisionEnded?: (projectId: string, ended: RevisionEnded) => Promise<void>;
  // A revision still waiting for the slot was stopped: the chat that asked is told (best effort, never throws).
  waitingRevisionStopped?: (projectId: string, itemId: string, request: RevisionRequest) => Promise<void>;
};

// Ticket text is untrusted: what reaches the agent from the ticket is kept short.
export const TICKET_NUDGE_CHARS = 500;
const EDIT_TITLE_CHARS = 100;
const EDIT_BODY_CHARS = 450;
// New runs one pump may make when their agents start but don't take the slot.
const MAX_NEW_RUNS_PER_PUMP = 3;

const RETRY_NOTE = "retryNote:";
const PENDING_STOP = "pendingStop:";
const REVISION = "revision:";

/**
 * A revision of an open PR asked for in a chat, kept at `revision:<itemId>` from the time it is queued
 * until its run ends: the PR (its number, branch and link), what the development agent is to do (or only
 * an empty commit to retrigger CI), the chat that asked, and the attempt it follows.
 */
export type RevisionRequest = {
  prNumber: number;
  headRef: string;
  prUrl: string;
  instruction: string;
  emptyCommit: boolean;
  chatId: string;
  after: number;
};

/** What the chat asks for; queueRevision finds the rest (the branch, the link, the attempt) itself. */
export type RevisionAsk = Pick<RevisionRequest, "prNumber" | "instruction" | "emptyCommit" | "chatId">;

const ALREADY_RUNNING = "a revision or build is already running";

function ok(): BuildResult {
  return { ok: true };
}

function refuse(status: 404 | 409 | 502, error: string): BuildResult {
  return { ok: false, status, error };
}

const UNREACHABLE = "Phil couldn't reach this build. Try again in a moment.";

// For Phil's developers.
function logFailure(event: string, detail: Record<string, unknown>, err: unknown): void {
  console.error(event, { ...detail, error: describeError(err) });
}

// ---------- The slot ----------

/** Retries pending stops, fills the build slot if it is free, and delivers pending retry notes. */
export async function pumpBuilds(d: BuildDeps, projectId: string): Promise<void> {
  const project = await getProject(d.db, projectId);
  if (!project) return;
  // A run whose stop hasn't reached it may still be building: nothing new starts beside it.
  let failed = await retryPendingStops(d);
  if (!failed && project.status !== "paused") {
    // Whether or not the slot is free: a resumed run is only queued, and waits for it.
    if (await resumeFactoryBudgetPauses(d, projectId)) failed = true;
    if (!(await activeRun(d.db, projectId)) && (await fillSlot(d, project))) failed = true;
  }
  if (await deliverRetryNotes(d)) failed = true;
  // A stop still pending (from this pump or an earlier call) keeps its retry armed.
  if ((await d.storage.list({ prefix: PENDING_STOP, limit: 1 })).size > 0) failed = true;
  if (failed) await d.retryLater();
  else await d.settled();
}

// True if a start or a stop failed (the pump ends there).
async function fillSlot(d: BuildDeps, project: Project): Promise<boolean> {
  for (const run of await listProjectRuns(d.db, project.id, ["queued"])) {
    const item = await getItem(d.db, run.itemId);
    if (item?.state !== "building") {
      // Its ticket was closed or unlabelled (or the item moved on): it must not build.
      if (!(await endRun(d, run, "dropped"))) return true;
      continue;
    }
    const room = await budgetRoom(d, project.id, run.itemId);
    if (room !== "fits") return room === "failed";
    const started = await startRun(d, run);
    if (started !== "idle") return started === "failed";
  }
  for (let i = 0; i < MAX_NEW_RUNS_PER_PUMP; i++) {
    const item = await nextQueuedItem(d.db, project.id);
    if (!item) return false;
    // A pr_open item waits for the slot only with a revision; one queued without (its entry lost) leaves the queue.
    if (item.state === "pr_open" && !(await d.storage.get<RevisionRequest>(REVISION + item.id))) {
      await setItem(d.db, item.id, { buildQueuedAt: null });
      continue;
    }
    const room = await budgetRoom(d, project.id, item.id);
    if (room !== "fits") return room === "failed";
    const started = await startRun(d, await newRun(d, project, item));
    if (started !== "idle") return started === "failed";
  }
  return false;
}

// Whether a build's estimate fits the factory budget. "wait": it doesn't (the item records budget_wait;
// the Ledger now has the project on its waiting list and calls budgetReleased when the budget frees);
// "failed": the Ledger couldn't be asked (unavailable is retried like any failed start, never a wait).
async function budgetRoom(d: BuildDeps, projectId: string, itemId: string): Promise<"fits" | "wait" | "failed"> {
  const answer = await askCanStart(d, projectId, { itemId });
  if (answer === "failed") return "failed";
  if (answer.ok) return "fits";
  const { limit, spentUsd, limitUsd, resetsAt, timezone } = answer;
  await recordBudgetWait(d.db, itemId, { limit, spentUsd, limitUsd, resetsAt, timezone });
  return "wait";
}

// The Ledger's canStart for a build's estimate; "failed" if the estimate couldn't be read or the Ledger
// couldn't be asked. A refusal puts the project on the Ledger's waiting list.
async function askCanStart(d: BuildDeps, projectId: string, detail: Record<string, unknown>): Promise<Awaited<ReturnType<LedgerPort["canStart"]>> | "failed"> {
  try {
    return await d.ledger.canStart(await averageBuildCostUsd(d.db), { projectId });
  } catch (err) {
    logFailure("build.budget_check_failed", { projectId, ...detail }, err);
    return "failed";
  }
}

/**
 * Records that the item waits for the factory budget (the web shows its latest `budget_wait`). Not
 * again while the item's latest event is already a `budget_wait` saying the same thing (same limit,
 * amount and reset, which is all its text is built from): the Ledger's release may pump, or wake, a
 * project the budget still can't fit every 15 minutes, and that mustn't fill the feed. Spend isn't
 * compared, or every release after any spend would add one. A raised limit, or another limit blocking
 * after a reset, is recorded, so the reason shown stays true.
 */
export async function recordBudgetWait(db: SqlDb, itemId: string, refusal: Refusal): Promise<void> {
  const latest = await db.first<{ kind: string; detail_json: string }>(
    "SELECT kind, detail_json FROM item_events WHERE item_id = ? ORDER BY at DESC, rowid DESC LIMIT 1",
    [itemId],
  );
  if (latest?.kind === "budget_wait") {
    const shown = JSON.parse(latest.detail_json) as Partial<Refusal>;
    if (shown.limit === refusal.limit && shown.limitUsd === refusal.limitUsd && shown.resetsAt === refusal.resetsAt) return;
  }
  await appendEvent(db, itemId, "budget_wait", { ...refusal, text: refusalText(refusal, "waiting") });
}

/**
 * Runs the factory budget paused are queued again once a build's estimate fits (canStart), by every
 * pump: so a pause written after the Ledger's release (the refusal lists the project at once, the pause
 * lands rounds later) is still resumed, by the pump its own pause triggers (runFinished) or a later
 * one. While the estimate doesn't fit they stay paused, and canStart's refusal lists the project again
 * for the next release. A run that can't be reached doesn't stop the others or the pump; true if any
 * couldn't be (the pump is retried later). Resuming a run already queued is refused, harmlessly.
 */
async function resumeFactoryBudgetPauses(d: BuildDeps, projectId: string): Promise<boolean> {
  const paused = (await listProjectRuns(d.db, projectId, ["needs_you"])).filter((r) => r.questionKind === "factory_budget");
  if (paused.length === 0) return false;
  // No budget_wait is recorded for a refusal here: the item shows its run's pause.
  const answer = await askCanStart(d, projectId, { runIds: paused.map((r) => r.id) });
  if (answer === "failed") return true;
  if (!answer.ok) return false;
  let failed = false;
  for (const run of paused) {
    try {
      const reply = await d.runAgent(run.id).resumeFromFactoryBudget();
      if (!reply.ok) console.error("build.factory_resume_refused", { runId: run.id, reason: reply.refused });
    } catch (err) {
      logFailure("build.factory_resume_failed", { runId: run.id }, err);
      failed = true;
    }
  }
  return failed;
}

// "started" once the project has a run building; "failed" if the agent couldn't be reached (the run
// stays queued for the next pump); "idle" if the agent answered but the run isn't running (one that
// ended already). A revision run is started with its revision, while the item keeps it.
async function startRun(d: BuildDeps, run: Run): Promise<"started" | "failed" | "idle"> {
  try {
    const revision = run.kind === "revision" ? await d.storage.get<RevisionRequest>(REVISION + run.itemId) : undefined;
    const agent = d.runAgent(run.id);
    if (revision) await agent.start(run.id, { revision: { instruction: revision.instruction, emptyCommit: revision.emptyCommit, chatId: revision.chatId } });
    else await agent.start(run.id);
  } catch (err) {
    logFailure("build.start_failed", { runId: run.id }, err);
    return (await activeRun(d.db, run.projectId)) ? "started" : "failed";
  }
  return (await activeRun(d.db, run.projectId)) ? "started" : "idle";
}

// The item's next attempt. Its branch is phil/<key>, or phil/<key>-<attempt> once an earlier attempt
// pushed (the RunAgent adds a further suffix if GitHub already has the branch). A pr_open item's attempt
// is its waiting revision instead: a run of kind revision on the PR's own branch, never suffixed, with
// the PR's number and link. Its entry stays until the run ends. Attempts are numbered across both kinds.
async function newRun(d: BuildDeps, project: Project, item: Item): Promise<Run> {
  const earlier = await listRuns(d.db, item.id);
  const attempt = (earlier.at(-1)?.attempt ?? 0) + 1;
  const revision = item.state === "pr_open" ? await d.storage.get<RevisionRequest>(REVISION + item.id) : undefined;
  if (revision) {
    // The run that opened the PR: a draft PR stays a draft in the revision's summary.
    const opened = earlier.filter((r) => r.prNumber === revision.prNumber).at(-1);
    const run = await createRun(d.db, item, {
      attempt,
      budgetUsd: buildBudget(project),
      branch: revision.headRef,
      kind: "revision",
      prNumber: revision.prNumber,
      prUrl: revision.prUrl,
      // The PR was open when the revision was queued; ticket sync records a merge or close after that.
      prState: "open",
      draft: opened?.draft ?? false,
    });
    await setItem(d.db, item.id, { state: "building", buildQueuedAt: null });
    await appendEvent(d.db, item.id, "revision_started", { runId: run.id, attempt, prNumber: revision.prNumber });
    return run;
  }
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

/** The item's revision request (waiting for the slot, or its run not yet ended), if any. */
export function revisionRequest(storage: DurableObjectStorage, itemId: string): Promise<RevisionRequest | undefined> {
  return storage.get<RevisionRequest>(REVISION + itemId);
}

/** Forgets the item's waiting revision, if any (its item was dropped). */
export async function forgetRevision(storage: DurableObjectStorage, itemId: string): Promise<void> {
  await storage.delete(REVISION + itemId);
}

/**
 * What the ticket hears when a revision ends (the spec's table). Nothing when its PR merged or closed: the
 * ticket already heard that, from ticket sync.
 */
export function revisionEndComment(ended: RevisionEnded): string | null {
  if (revisionStoppedByPr(ended)) return null;
  switch (ended.outcome) {
    case "pushed":
      return revisionPushedText(ended.sha ?? "", ended.instruction);
    case "no_changes":
      return "Revision made no changes.";
    case "failed":
      return `Revision failed: ${ended.reason ?? "unknown"}`;
    case "stopped":
      return "Revision stopped.";
  }
}

/**
 * A revision run ended (the RunAgent's runFinished): the ticket gets its comment (keyed by the run, so a
 * report sent again adds nothing), and the item's revision request is forgotten if it is this run's (one
 * it followed: a request queued after the run ended follows it, and is kept). Returns the request it
 * forgot, or null (already forgotten, or not this run's).
 */
export async function endRevision(d: BuildDeps, projectId: string, ended: RevisionEnded): Promise<RevisionRequest | null> {
  const item = await getItem(d.db, ended.itemId);
  const comment = revisionEndComment(ended);
  if (item && item.projectId === projectId && comment !== null) {
    await enqueueTicketUpdates(d.db, item, revisionEndedUpdates(item.id, ended.runId, comment), d.now());
  }
  const request = await d.storage.get<RevisionRequest>(REVISION + ended.itemId);
  const mine = request !== undefined && request.after < ended.attempt;
  if (mine) await d.storage.delete(REVISION + ended.itemId);
  await d.deliverTicketUpdates(projectId);
  return mine ? request : null;
}

/**
 * The item's PR `prNumber` merged or closed (ticket sync recorded it): a revision of it can't go on. One
 * under way (running or paused) is stopped with the PR's outcome; its ending tells the chat, and the
 * ticket nothing more (revisionEndComment). One still waiting for the slot is dropped here: the item leaves
 * the build queue, `revision_dropped` is recorded and the request forgotten, which is returned so the chat
 * that asked can be told. Null when there was nothing waiting. Safe to repeat.
 */
export async function endRevisionOfPr(d: BuildDeps, itemId: string, prNumber: number, merged: boolean): Promise<RevisionRequest | null> {
  const run = await latestRun(d.db, itemId);
  const live = run !== null && LIVE_STATUSES.has(run.status);
  if (run && live && run.kind === "revision" && run.prNumber === prNumber) {
    await endRun(d, run, merged ? "pr_merged" : "pr_closed");
    return null;
  }
  const request = await d.storage.get<RevisionRequest>(REVISION + itemId);
  if (!request || request.prNumber !== prNumber || live) return null;
  await d.db.batch([
    { sql: "UPDATE items SET build_queued_at = NULL, updated_at = ? WHERE id = ? AND state != 'building'", params: [Date.now(), itemId] },
    eventStatement(itemId, "revision_dropped", { prNumber, merged }),
  ]);
  await d.storage.delete(REVISION + itemId);
  return request;
}

/**
 * Queues a revision of the item's open PR, asked for in a chat. Only a pr_open item with no live run and
 * no revision already waiting; and only while GitHub says the PR is open (it also gives the PR's branch
 * and link). The item stays pr_open, so a mention or a ticket edit behaves as for any open PR, and waits
 * for the slot with `build_queued_at` set. In one batch the queue place and the ticket's comment are
 * recorded; the request is kept at `revision:<itemId>` for newRun. The comment is delivered and the slot
 * filled at once.
 */
export async function queueRevision(d: BuildDeps, projectId: string, itemId: string, ask: RevisionAsk): Promise<BuildResult> {
  const item = await getItem(d.db, itemId);
  if (!item || item.projectId !== projectId) return refuse(404, "No such item");
  const project = await getProject(d.db, projectId);
  if (!project) return refuse(404, "No such project");
  const merged = `PR #${ask.prNumber} is merged; there's nothing to revise.`;
  if (item.state === "merged") return refuse(409, merged);
  const runs = await listRuns(d.db, item.id);
  const latest = runs.at(-1);
  const live = latest !== undefined && LIVE_STATUSES.has(latest.status);
  let waiting = await d.storage.get<RevisionRequest>(REVISION + item.id);
  // An entry with nothing queued or running is one a stop or a drop left behind: it doesn't block.
  if (waiting && item.buildQueuedAt === null && !live) {
    await d.storage.delete(REVISION + item.id);
    waiting = undefined;
  }
  // An item Phil isn't working on (stopped, failed, dropped) isn't waiting on its PR: its state is named,
  // rather than the item called busy. One building or queued (in triage or for the slot) is busy.
  if (!WORKING_STATES.has(item.state)) {
    return refuse(409, `PR #${ask.prNumber}'s item is ${item.state} in Phil; I can only revise a pull request Phil is waiting on.`);
  }
  if (item.state !== "pr_open" || live || waiting) return refuse(409, ALREADY_RUNNING);
  let pr: Awaited<ReturnType<PrClient["getPullRequest"]>>;
  try {
    pr = await d.github().getPullRequest(project.repo, ask.prNumber);
  } catch (err) {
    logFailure("build.pr_lookup_failed", { itemId: item.id, prNumber: ask.prNumber }, err);
    return refuse(502, "Phil couldn't check the pull request on GitHub. Try again.");
  }
  if (pr.merged) return refuse(409, merged);
  if (pr.state !== "open") return refuse(409, `PR #${ask.prNumber} is closed; there's nothing to revise.`);
  // The run that opened the PR, for what a fake GitHub (or an older answer) leaves out.
  const opened = runs.filter((r) => r.prNumber === ask.prNumber).at(-1);
  const headRef = pr.headRef ?? opened?.branch ?? null;
  if (!headRef) return refuse(502, "Phil couldn't check the pull request on GitHub. Try again.");
  const request: RevisionRequest = { ...ask, headRef, prUrl: pr.url ?? opened?.prUrl ?? "", after: latest?.attempt ?? 0 };
  const now = d.now();
  await d.db.batch([
    { sql: "UPDATE items SET build_queued_at = ?, updated_at = ? WHERE id = ?", params: [now, Date.now(), item.id] },
    ...enqueueStatements(item, revisionQueuedUpdates(item.id, crypto.randomUUID(), ask.instruction), now),
  ]);
  await d.storage.put(REVISION + item.id, request);
  await d.deliverTicketUpdates(projectId);
  await pumpQuietly(d, projectId);
  return ok();
}

// A retry's note, for the item's next attempt: the first run with an attempt above `after`.
type RetryNote = { note: string; after: number };
// The states of an item whose retry note still waits for the attempt to be made.
const WAITS_FOR_ATTEMPT: ReadonlySet<Item["state"]> = new Set<Item["state"]>(["triaging", "checking", "waiting", "ready"]);

// A retry's note goes to the new attempt as the user's first nudge, once that run has started; until
// it is delivered it waits in storage (however long the new attempt waits for the slot). True if a
// delivery failed.
async function deliverRetryNotes(d: BuildDeps): Promise<boolean> {
  let failed = false;
  for (const [key, pending] of await d.storage.list<RetryNote>({ prefix: RETRY_NOTE })) {
    const itemId = key.slice(RETRY_NOTE.length);
    const run = await latestRun(d.db, itemId);
    if (!run || run.attempt <= pending.after) {
      // The new attempt isn't made yet. Its item waits for it, in the queue or (retried before it ever
      // built) in triage, unless the item has moved on.
      const item = await getItem(d.db, itemId);
      if (!item || !WAITS_FOR_ATTEMPT.has(item.state)) await d.storage.delete(key);
      continue;
    }
    if (!LIVE_STATUSES.has(run.status)) {
      await d.storage.delete(key); // the new attempt ended before it started: nothing to tell
      continue;
    }
    if (run.startedAt === null) continue;
    try {
      const reply = await d.runAgent(run.id).nudge(pending.note, "user");
      if (!reply.ok) continue; // not started on its side yet: next pump
      await d.storage.delete(key);
    } catch (err) {
      logFailure("build.retry_note_failed", { runId: run.id }, err);
      failed = true;
    }
  }
  return failed;
}

// ---------- Failing closed ----------

// Ends a live run for this reason. One whose agent never started is ended in the database; any other
// is stopped by its agent, and if that can't be reached, ended in the database (the agent checks it
// before pushing and before opening a PR) with the stop retried on later pumps.
// A stop that couldn't reach its run, retried on each pump. `failures`: retries that failed so far.
type PendingStop = { reason: StopReason; itemId: string; failures: number };
// After this many failed retries the run's feed says the stop hasn't got through (once).
const STOP_NOTICE_AFTER = 3;
const STOP_NOTICE = "Couldn't reach this build to stop it; retrying";

// True if the stop reached the run (or none was needed); false if it is left pending.
async function endRun(d: BuildDeps, run: Run, reason: StopReason): Promise<boolean> {
  if (run.startedAt === null) {
    // No RunAgent will report this ending, so a revision's is handled here: its request forgotten, the
    // ticket's comment, and the chat that asked told.
    if ((await endInDatabase(d, run, reason)) && run.kind === "revision") await endUnstartedRevision(d, run, reason);
    return true;
  }
  try {
    await d.runAgent(run.id).stop(reason);
    await d.storage.delete(PENDING_STOP + run.id);
    return true;
  } catch (err) {
    logFailure("build.stop_failed", { runId: run.id, reason }, err);
    await endInDatabase(d, run, reason);
    await d.storage.put(PENDING_STOP + run.id, { reason, itemId: run.itemId, failures: 0 } satisfies PendingStop);
    await d.retryLater();
    return false;
  }
}

// Only a live run is ended here, in one statement: an ending the run reached meanwhile (a PR opened,
// a failure, its own stop) is never overwritten, and then nor is its item's state. A revision's item
// goes back to its open PR (if it is still building), whatever stopped it.
// True if it ended the run here.
async function endInDatabase(d: BuildDeps, run: Run, reason: StopReason): Promise<boolean> {
  const ended = await updateRun(d.db, run.id, { status: "stopped", outcome: STOP_OUTCOMES[reason], endedAt: d.now() }, [...LIVE_STATUSES]);
  if (ended && run.kind === "revision") await setItemStateFrom(d.db, run.itemId, "building", "pr_open");
  else if (ended && reason === "user") await setItemStateUnlessDropped(d.db, run.itemId, "stopped");
  return Boolean(ended);
}

// A revision run that never started ended here: its ending is the one its RunAgent would have reported, a
// stop with this reason, carrying the instruction and the chat from its request.
async function endUnstartedRevision(d: BuildDeps, run: Run, reason: StopReason): Promise<void> {
  if (run.prNumber === null) return;
  const request = await d.storage.get<RevisionRequest>(REVISION + run.itemId);
  const ended: RevisionEnded = {
    runId: run.id,
    itemId: run.itemId,
    attempt: run.attempt,
    prNumber: run.prNumber,
    instruction: request?.instruction ?? "",
    chatId: request?.chatId ?? "",
    outcome: "stopped",
    reason: STOP_OUTCOMES[reason],
  };
  if (d.revisionEnded) await d.revisionEnded(run.projectId, ended);
  else await endRevision(d, run.projectId, ended);
}

// True if a stop still can't reach its run.
async function retryPendingStops(d: BuildDeps): Promise<boolean> {
  let failed = false;
  for (const [key, pending] of await d.storage.list<PendingStop>({ prefix: PENDING_STOP })) {
    const runId = key.slice(PENDING_STOP.length);
    try {
      await d.runAgent(runId).stop(pending.reason);
      await d.storage.delete(key);
    } catch (err) {
      logFailure("build.stop_retry_failed", { runId, reason: pending.reason }, err);
      failed = true;
      const failures = pending.failures + 1;
      try {
        // So the wait isn't silent: the project's builds are held until this stop gets through. Written
        // before the count, so a failed write is tried again on the next retry.
        if (failures === STOP_NOTICE_AFTER) await appendRunEvent(d.db, { id: runId, itemId: pending.itemId }, "error", STOP_NOTICE);
        await d.storage.put(key, { ...pending, failures } satisfies PendingStop);
      } catch (noticeErr) {
        logFailure("build.stop_notice_failed", { runId }, noticeErr);
      }
    }
  }
  return failed;
}

// ---------- What the user asks for ----------

/** Start build: queues a ready item (one that was ready before builds started on their own). */
export async function requestBuild(d: BuildDeps, projectId: string, itemId: string): Promise<BuildResult> {
  const item = await getItem(d.db, itemId);
  if (!item || item.projectId !== projectId) return refuse(404, "No such item");
  if (item.state !== "ready") return refuse(409, "Only a ready item can be built");
  const latest = await latestRun(d.db, item.id);
  if (latest && LIVE_STATUSES.has(latest.status)) return refuse(409, "This item is already building");
  await queueBuild(d, item);
  await pumpQuietly(d, projectId);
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
  if (item.state !== "pr_open" && item.state !== "failed" && item.state !== "stopped" && !budgetPaused) {
    return refuse(409, "Only a failed or stopped build, one waiting on its budget, or a closed pull request can be retried");
  }
  // A pr_open item, or one stopped while its PR was open: a new attempt would open a second PR for the
  // ticket (or rebuild merged work), so only a PR closed without merging lets it through.
  if (item.state === "pr_open" || latest?.prNumber != null) {
    const refused = await refusePrRetry(d, projectId, latest);
    if (refused) return refused;
  }
  if (budgetPaused && latest) await endRun(d, latest, "retry");
  // The move to ready and the ticket's "Retrying." go in one batch: either both are recorded or neither.
  const now = d.now();
  await d.db.batch([
    { sql: "UPDATE items SET state = ?, build_queued_at = ?, updated_at = ? WHERE id = ?", params: ["ready", now, Date.now(), item.id] },
    ...enqueueStatements(item, retryUpdates(item.id, crypto.randomUUID()), now),
  ]);
  await rememberRetryNote(d.storage, item.id, note, latest?.attempt ?? 0);
  await appendEvent(d.db, item.id, "retry_requested", { note });
  await pumpQuietly(d, projectId);
  return ok();
}

/**
 * A retry's note, kept for the item's first attempt after `after` (its first nudge once that run starts);
 * none clears a note left from an earlier retry.
 */
export async function rememberRetryNote(storage: DurableObjectStorage, itemId: string, note: string | null, after: number): Promise<void> {
  if (note) await storage.put(RETRY_NOTE + itemId, { note, after } satisfies RetryNote);
  else await storage.delete(RETRY_NOTE + itemId);
}

// An item whose latest run opened a pull request is retried only once that PR was closed without merging. A
// merge already recorded (webhook or safety check, ticket-sync/pr.ts) is final; otherwise GitHub is asked,
// since a PR recorded closed may have been reopened. Only when GitHub can't be reached is a recorded close
// taken as it is.
async function refusePrRetry(d: BuildDeps, projectId: string, latest: Run | null): Promise<BuildResult | null> {
  const project = await getProject(d.db, projectId);
  if (!project) return refuse(404, "No such project");
  if (!latest || latest.prNumber === null) return refuse(409, "This item has no pull request");
  if (latest.prState === "merged") return refuse(409, "Its pull request was merged: there is nothing to retry");
  let pr: { state: "open" | "closed"; merged: boolean };
  try {
    pr = await d.github().getPullRequest(project.repo, latest.prNumber);
  } catch (err) {
    logFailure("build.pr_lookup_failed", { runId: latest.id }, err);
    if (latest.prState === "closed") return null;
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

/**
 * Stop work: what the user asked for in the Stop dialog (`by: "user"`), or a ticket moved away while Phil
 * worked on it (`by: "ticket"`). `stopId` keys the ticket's updates: a random UUID for a user's stop, the
 * webhook's delivery ID for a ticket move. `statusId` is written to the ticket only when `writeStatus`.
 * `ended`: the ticket was closed, deleted or lost the phil label (with keepInQueue false). The run is ended
 * for that reason, `dropped` is recorded with it, and the ticket gets `updates` instead of stopUpdates
 * (`comment` is then unused).
 */
export type StopWork = {
  stopId: string;
  comment: string;
  statusId: string | null;
  writeStatus: boolean;
  keepInQueue: boolean;
  by: "user" | "ticket";
  ended?: { reason: "closed" | "deleted" | "unlabeled"; updates: NewUpdate[] };
};

/**
 * Stops work on an item Phil is working on (WORKING_STATES): its live run, if any, is ended (failing closed
 * if its agent can't be reached; a PR already open is left alone). Then, in one batch, the item becomes
 * `stopped` (kept in Phil's queue, so Retry can start it again) or `dropped` (its ticket_status_before
 * forgotten), leaves the triage and build queues, records `work_stopped`, sets aside the ticket's forward
 * status rows not yet delivered, and queues the ticket's updates (stopUpdates). A stop by the ticket records the status it moved to as Phil's own, so the move it made
 * isn't taken for another. The updates are then delivered.
 *
 * The user's Stop on a pr_open item whose revision still waits for the slot stops only the revision: the
 * request goes, the item leaves the build queue and stays pr_open (a revision never strands an open PR),
 * the ticket hears "Revision stopped.", with no status or label change, and the chat that asked is told. Any other stop also forgets a
 * waiting revision, so it can't block the next one. A stop (not an ending of the ticket) of a revision
 * under way likewise stops only that run; its RunAgent's ending does the rest.
 */
export async function stopWork(d: BuildDeps, projectId: string, itemId: string, s: StopWork): Promise<BuildResult> {
  const item = await getItem(d.db, itemId);
  if (!item || item.projectId !== projectId) return refuse(404, "No such item");
  if (!WORKING_STATES.has(item.state)) return refuse(409, "Only an item Phil is working on can be stopped");
  const run = await latestRun(d.db, item.id);
  const request = item.state === "pr_open" && !(run && LIVE_STATUSES.has(run.status)) ? await d.storage.get<RevisionRequest>(REVISION + item.id) : undefined;
  const waitingRevision = request !== undefined;
  if (request && s.by === "user" && !s.ended) {
    const now = d.now();
    await d.db.batch([
      { sql: "UPDATE items SET build_queued_at = NULL, updated_at = ? WHERE id = ?", params: [Date.now(), item.id] },
      eventStatement(item.id, "revision_stopped", { by: s.by }),
      ...enqueueStatements(item, revisionStoppedUpdates(item.id, s.stopId), now),
    ]);
    await d.storage.delete(REVISION + item.id);
    await d.deliverTicketUpdates(projectId);
    await d.waitingRevisionStopped?.(projectId, item.id, request);
    return ok();
  }
  if (waitingRevision) await d.storage.delete(REVISION + item.id);
  // A revision under way (running or paused): only it is stopped, as for one still waiting. Its ending
  // puts the item back at pr_open and tells the ticket "Revision stopped."; the ticket's status and labels
  // stay. A ticket that moved keeps the status it moved to, recorded as Phil's own (as below).
  if (run && run.kind === "revision" && LIVE_STATUSES.has(run.status) && !s.ended) {
    await endRun(d, run, "user");
    if (s.by === "ticket") await setItem(d.db, item.id, { lastWrittenStatus: s.statusId });
    await appendEvent(d.db, item.id, "revision_stopped", { by: s.by });
    return ok();
  }
  // A deleted ticket's run ends as for a closed one.
  const reason: StopReason = !s.ended ? "user" : s.ended.reason === "unlabeled" ? "unlabeled" : "closed";
  if (run && LIVE_STATUSES.has(run.status)) await endRun(d, run, reason);
  const state = s.keepInQueue ? "stopped" : "dropped";
  const sets = ["state = ?", "pending_since = NULL", "build_queued_at = NULL", "updated_at = ?"];
  const params: unknown[] = [state, Date.now()];
  if (state === "dropped") sets.push("ticket_status_before = NULL");
  if (s.by === "ticket") {
    sets.push("last_written_status = ?");
    params.push(s.statusId);
  }
  await d.db.batch([
    { sql: `UPDATE items SET ${sets.join(", ")} WHERE id = ?`, params: [...params, item.id] },
    eventStatement(item.id, "work_stopped", { by: s.by, statusId: s.statusId, keepInQueue: s.keepInQueue }),
    ...(s.ended ? [eventStatement(item.id, "dropped", { reason: s.ended.reason })] : []),
    // A "starts building" or "PR opened" status still waiting (an outage) must not land after the stop.
    supersedeForwardStatusesStatement(projectId, item.externalId),
    ...enqueueStatements(item, s.ended ? s.ended.updates : stopUpdates(item.id, s.stopId, s), d.now()),
  ]);
  await d.deliverTicketUpdates(projectId);
  return ok();
}

// Calls the RunAgent of the item's live run: its refusal is a 409, an error a 502. The pump after a
// change that went through doesn't decide the result: it is retried on its own if it fails.
async function callRun(
  d: BuildDeps,
  projectId: string,
  itemId: string,
  call: (agent: RunAgentStub) => Promise<RunReply>,
  pump: boolean,
): Promise<BuildResult> {
  const found = await liveRun(d, projectId, itemId);
  if ("refused" in found) return found.refused;
  let reply: RunReply;
  try {
    reply = await call(d.runAgent(found.run.id));
  } catch (err) {
    logFailure("build.call_failed", { runId: found.run.id }, err);
    return refuse(502, UNREACHABLE);
  }
  if (!reply.ok) return refuse(409, reply.refused);
  if (pump) await pumpQuietly(d, projectId);
  return ok();
}

// A pump after the user's change went through: a failure is logged and retried later, not returned.
async function pumpQuietly(d: BuildDeps, projectId: string): Promise<void> {
  try {
    await pumpBuilds(d, projectId);
  } catch (err) {
    logFailure("build.pump_failed", { projectId }, err);
    try {
      await d.retryLater();
    } catch {
      // The storage is failing too; the next event or runFinished pumps again.
    }
  }
}

async function liveRun(d: BuildDeps, projectId: string, itemId: string): Promise<{ run: Run } | { refused: BuildResult }> {
  const item = await getItem(d.db, itemId);
  if (!item || item.projectId !== projectId) return { refused: refuse(404, "No such item") };
  const run = await latestRun(d.db, item.id);
  if (!run || !LIVE_STATUSES.has(run.status)) return { refused: refuse(409, "This item has no build in progress") };
  return { run };
}

// ---------- The ticket, during a build ----------

/** What a ticket comment tells a building item's run: its text, cut short. None for an empty comment. */
export function ticketCommentNudge(body: string | undefined): string | null {
  const text = (body ?? "").trim();
  return text === "" ? null : text.slice(0, TICKET_NUDGE_CHARS);
}

/** What a ticket edit tells a building item's run: the new title and the start of the description. */
export function ticketEditNudge(title: string, body: string): string {
  const cut = body.length > EDIT_BODY_CHARS;
  return `Ticket edited. New title: ${title.slice(0, EDIT_TITLE_CHARS)}\n\n${body.slice(0, EDIT_BODY_CHARS)}${cut ? "\n[description truncated]" : ""}`;
}

/** A ticket edit or comment reaches the item's run at its next round, marked as from the ticket. */
export async function nudgeFromTicket(d: BuildDeps, item: Item, text: string): Promise<void> {
  const run = await latestRun(d.db, item.id);
  if (!run || !LIVE_STATUSES.has(run.status)) return;
  try {
    const reply = await d.runAgent(run.id).nudge(text, "ticket");
    if (!reply.ok) console.error("build.ticket_nudge_refused", { runId: run.id, reason: reply.refused });
  } catch (err) {
    logFailure("build.ticket_nudge_failed", { runId: run.id }, err);
  }
}

// ---------- Pausing ----------

/** The project was paused: a running build holds at its next round boundary. */
export async function holdBuilds(d: BuildDeps, projectId: string): Promise<void> {
  for (const run of await listProjectRuns(d.db, projectId, ["running"])) {
    try {
      const reply = await d.runAgent(run.id).hold();
      if (!reply.ok) console.error("build.hold_refused", { runId: run.id, reason: reply.refused });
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
