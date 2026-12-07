// The RunAgent: one Durable Object per build run (named by the run ID). It drives one build attempt as a
// state machine stepped by its alarm, one step per alarm, so nothing holds the project's serial chain.
// The steps themselves are in steps.ts (and a lost sandbox's recovery in recovery.ts); this is the
// shell: starting, stepping, pausing, the endings, and what the user (or the ticket) sends a run.
//
// Every terminal state is first recorded in storage with the stage closed (end), and the sandbox's
// grants (round token, push) are revoked; then finishing up (finish), a step of its own retried until
// done, sets the run's status, outcome and end time and the item's state, queues the ticket's updates
// (PR opened, or the failure) and the feed line, destroys the sandbox (a retry starts from a fresh one), and calls
// onFinished once so the project can start its next build. Once a run is finishing, no step moves it
// elsewhere (next() refuses), except a PR that opened meanwhile, which always ends it as pr_open.
// A stop runs nothing in the sandbox itself: finishing up kills the agent first. A dropped item is
// never brought back by an ending, and a run whose item was dropped (or that was stopped in the
// database) is stopped before it pushes or opens a PR (steps.ts re-checks both).
//
// Status routing at each alarm: running steps on; failed, stopped and pr_open (set from outside) go
// straight to finishing up; needs_you, held and queued wait, with no alarm, until start() is called
// again.
//
// Pauses (a question, a refused budget, a paused project's hold) are not endings: the grants are
// revoked, the run's status, question and feed line are set (the `pause` step, retried like finish),
// onFinished frees the project's slot, and the sandbox is left to sleep. The ticket gets a comment (queued; see below).
//
// What goes on the ticket (a start, a pause, a PR, a failure) is only ever queued here (ticket_updates, keyed
// so a replay adds nothing) and the project agent is poked to deliver it: a build never waits on Linear
// or GitHub.
// answer(), raiseBudget(), resumeFromFactoryBudget() and release() set the run back to queued; the
// project calls start() when its slot is free, and the run resumes at the step that paused.
//
// Alarms run at least once. A RunFailure or a JudgeError a step throws ends the run as failed (a
// BudgetReachedError or a FactoryBudgetError pauses it instead), unless a PR is already open (then the
// step is retried). Any other error a step throws (the sandbox or the database hiccuping, or a
// FactoryBudgetUnavailableError: the Ledger unreachable) runs the step again after RETRY_MS,
// with a feed line, up to MAX_RETRIES times in a row; past that the run fails. An error outside a step
// (loading the run, recording the failure itself) re-arms the alarm after RETRY_MS, up to MAX_RETRIES
// times in a row. Past that (the database is likely down), Phil lets go: grants revoked, sandbox
// destroyed, the run's ending recorded as lost (pr_open if its PR is open), and finishing up retried
// hourly until the database answers. A run, item or project that no longer exists ends the run as lost
// (pr_open if its PR is open) straight away, with no retry.
//
// A revision run (kind `revision`: a change to an open PR asked for in a chat) differs at its endings:
// every one puts the item back at pr_open (unless it was dropped, or moved on: only an item still
// building is set, and not when a later attempt exists), none queues the build's ticket updates or sends
// its emails, and once the ending is applied the project is told how it went (runFinished with a
// RevisionEnded; retried with finishing up until it gets through), which tells the ticket and the chat.
// The "this run opened a PR, so never fail it" rule (kv `pr`) is a build's only: a revision can fail,
// though once its commit is pushed it ends pr_open whatever happens after. A pause on a revision tells
// the ticket nothing.
//
// It also answers what the sandbox's outbound handler needs: the repo, the registries, the current round
// token and push branch (and a revision's commit to push from), the build model, holding room in the
// budget for a model call Pi makes (at most MAX_MODEL_CALLS_IN_FLIGHT at once, kv modelCalls; then with
// the factory's Ledger), and recording that call when it ends.
import { DurableObject } from "cloudflare:workers";
import { FactoryBudgetError, ledgerFor, refusalText } from "../budget/hold";
import type { LedgerPort, LedgerReservation, Refusal } from "../budget/ledger";
import {
  type Item,
  type Project,
  type Run,
  getItem,
  getProject,
  getRun,
  latestRun,
  listRuns,
  philCommentIds,
  recordModelCall,
  registryHosts,
  setItemStateFrom,
  setItemStateUnlessDropped,
  updateRun,
} from "../db/repo";
import { type SqlDb, d1Sql } from "../db/sql";
import { enqueueTicketUpdates } from "../db/ticket-updates";
import type { Env } from "../env";
import { type NotifyEvent, notify, notifierFor } from "../notify/notifier";
import * as judgeModule from "../judge/judge";
import { BudgetReachedError, JudgeError, type Note, type Plan, type RunJudgeDeps } from "../judge/judge";
import { describeError, modelFor } from "../model/client";
import { adapterFor } from "../project-agent";
import { buildFailedUpdates, buildStartedUpdates, needsYouUpdates, prOpenedUpdates } from "../ticket-sync/events";
import { failureSetting } from "../ticket-sync/mapping";
import type { TicketAdapter } from "../tickets/types";
import type { PriorPlan } from "./brief";
import { SWEEP_COMMAND, killGroup } from "./commands";
import {
  ACCEPTED,
  type Revision,
  type RevisionEnded,
  type RunReply,
  type RunStartInput,
  STOP_OUTCOMES,
  type StopReason,
  TERMINAL_STATUSES,
  refused,
} from "./contract";
import { type PrClient, githubPrClient } from "./github-pr";
import { type AgentCallUsage, MAX_MODEL_CALLS_IN_FLIGHT, type ModelCallReservation } from "./outbound";
import { recoverLostSandbox } from "./recovery";
import { type SandboxClient, sandboxFor } from "./sandbox";
import { type JudgeFns, type Pause, type RunHost, RunFailure, type Step, type StepCtx, STAGE_NAMES, budgetQuestion, ended, feed, runStep } from "./steps";

/**
 * Test seams. Tests set these on the instance through `runInDurableObject`; production leaves them unset.
 */
export type RunHooks = {
  sandbox?: () => SandboxClient;
  judge?: JudgeFns;
  github?: PrClient;
  adapter?: () => Promise<TicketAdapter>;
  now?: () => number;
  db?: SqlDb;
  // The project's runFinished: the slot is free, and (with `ended`) how a revision ended.
  onFinished?: (projectId: string, ended?: RevisionEnded) => Promise<void>;
  // Another run's agent, for what a revision reads from the build that opened its PR.
  runAgent?: (runId: string) => { planCheck(): Promise<PriorPlan | null> };
  // The factory's budget, for the sandbox's model calls and Phil's judge calls alike.
  ledger?: LedgerPort;
  // Emails the user about the run (needs you, PR opened, failed). Runs off the run's path.
  notify?: (e: NotifyEvent) => Promise<unknown>;
  // Asks the project to deliver the ticket updates just queued (the default: the ProjectAgent's
  // deliverTicketUpdates). Runs off the run's path; a failure is only logged.
  ticketUpdates?: (projectId: string) => Promise<void>;
};

/** What SandboxOutbound reads from the run agent to build an OutboundCtx. */
export type RunOutboundState = {
  repo: string;
  registries: string[];
  roundToken: string | null;
  pushBranch: string | null;
  /** The one commit the push may create pushBranch at (or, for a revision, move it to). */
  pushSha: string | null;
  /** A revision's: the commit pushBranch must be at for the push to move it; null for a build (create only). */
  pushFrom: string | null;
  /** The only model the sandbox's model calls may name. */
  buildModel: string;
  budgetLeftUsd: number;
};

/**
 * A model call the outbound handler let through and hasn't settled: what it may cost, until when it is
 * held, and its hold with the factory's Ledger (set once the Ledger approved it).
 */
type InFlightCall = { usd: number; expiresAt: number; ledgerId?: string };

// A reservation not settled by then is let go (the call's outbound request was lost): longer than any
// one model call takes.
export const MODEL_CALL_HOLD_MS = 10 * 60_000;

/** How a run ended, recorded before finish applies it. `item` is the item's state for a stop by the user. */
type Ending = { status: Run["status"]; outcome: string; endedAt: number; stageTimes?: Run["stageTimes"]; item?: "stopped" };

const RETRY_MS = 30_000;
// Consecutive failed alarms before the agent stops retrying (about 10 minutes at RETRY_MS).
const MAX_RETRIES = 20;
// Past MAX_RETRIES (the database is likely down): finishing up is retried this often, indefinitely.
const SLOW_RETRY_MS = 3600_000;
const OUTCOME_CHARS = 500;
const LOST = "Phil lost track of this run";
const NOT_STARTED = "This run hasn't started";
const SWEEP_TIMEOUT_S = 60;

/** The run's stage times with its current stage closed at `at` (if it is open). */
function closeStage(run: Run, at: number): Run["stageTimes"] {
  const stageTimes = { ...run.stageTimes };
  const current = stageTimes[run.stage];
  if (current && current.end === undefined) stageTimes[run.stage] = { ...current, end: at };
  return stageTimes;
}

function outcomeOf(err: unknown): string {
  if (err instanceof RunFailure) return err.outcome;
  if (err instanceof JudgeError) return `Phil's ${err.step} step failed: ${err.message}`.slice(0, OUTCOME_CHARS);
  return `Run failed: ${describeError(err)}`.slice(0, OUTCOME_CHARS);
}

function prEnding(pr: { number: number }, endedAt: number): Ending {
  return { status: "pr_open", outcome: `PR #${pr.number} opened`, endedAt };
}

/** A revision whose commit (`sha`) is on its PR, ended without the run at hand (lost). */
function pushedEnding(sha: string, endedAt: number): Ending {
  return { status: "pr_open", outcome: `Pushed ${sha.slice(0, 7)} to the pull request`, endedAt };
}

export class RunAgent extends DurableObject<Env> {
  /**
   * Test seam: the hooks every RunAgent made from now on starts with, for tests where the project
   * creates the runs (so no test holds a run's stub before it starts). Production leaves it unset.
   */
  static testDefaults: RunHooks | undefined;

  // Test seams.
  hooks: RunHooks = { ...RunAgent.testDefaults };

  private get db(): SqlDb {
    return this.hooks.db ?? d1Sql(this.env.DB);
  }

  private get kv(): SyncKvStorage {
    return this.ctx.storage.kv;
  }

  private now(): number {
    return (this.hooks.now ?? Date.now)();
  }

  /**
   * Starts the run: marks it running (and its item building) and schedules the first step now. Called
   * again on a queued run (answered, budget raised, released), it resumes at the step that paused. A
   * running run is left as it is.
   *
   * The alarm is armed before anything is written (kv `starting` says a start is due): if a write
   * fails, or the call is lost, the alarm completes the start, so a run can't hold the slot with
   * nothing scheduled.
   *
   * A revision run's first start carries the revision (kv `revision`), kept for every step and ending
   * (a resume carries it again, unused).
   */
  async start(runId: string, input?: RunStartInput): Promise<void> {
    if (this.kv.get<Step>("step") === undefined) {
      this.kv.put("runId", runId);
      if (input?.revision) {
        const { instruction, emptyCommit, chatId } = input.revision;
        this.kv.put("revision", { instruction, emptyCommit, chatId } satisfies Revision);
      }
      this.kv.put("notes", [] satisfies Note[]);
      this.kv.put("starting", "fresh");
      this.kv.put("step", "setup" satisfies Step);
    } else {
      if (this.ended()) return;
      if (!this.kv.get<string>("starting")) {
        const run = await this.run();
        if (run.status !== "queued") return;
        this.kv.put("starting", "resume");
      }
    }
    this.kv.put("holdsSlot", true);
    // Answered (or released) while the pause was still being applied: applyPause arms the alarm.
    if (this.kv.get<Step>("step") === "pause") this.kv.put("resumeRequested", true);
    else await this.ctx.storage.setAlarm(this.now());
    await this.applyStart();
  }

  // The writes of a start (kv `starting`), each safe to repeat: the run running, its item building
  // (unless dropped meanwhile), and on a first start its first stage and feed line.
  private async applyStart(): Promise<void> {
    const how = this.kv.get<"fresh" | "resume">("starting");
    if (!how) return;
    const run = await this.run();
    // Only a run that is running once these writes are done makes its item building: one stopped or
    // ended meanwhile (from outside) leaves the item to whatever ended it.
    const running = run.status === "queued" || run.status === "running";
    if (how === "fresh") {
      const now = this.now();
      if (run.status === "queued") await updateRun(this.db, run.id, { status: "running", startedAt: now, stage: "setup", stageTimes: { setup: { start: now } } });
      if (running && !this.kv.get<boolean>("startFed")) {
        await feed(this.host(), run, "phil", `Stage: ${STAGE_NAMES.setup}`);
        this.kv.put("startFed", true);
      }
    } else if (run.status === "queued") {
      await updateRun(this.db, run.id, { status: "running", question: null, questionKind: null });
    }
    if (running) await setItemStateUnlessDropped(this.db, run.itemId, "building");
    // The ticket hears of a first start once: the keys make a replayed start add nothing.
    // Not for a dropped item (its ticket closed or lost the label): the move to building skipped it.
    // Not for a revision either: its ticket heard when it was queued, and keeps its status and labels.
    if (how === "fresh" && running && run.kind !== "revision") {
      const item = await getItem(this.db, run.itemId);
      if (item && item.state === "building") {
        await enqueueTicketUpdates(this.db, item, buildStartedUpdates(run.id), this.now());
        this.pokeTicketUpdates(run.projectId);
      }
    }
    this.kv.delete("starting");
  }

  // Asks the project to deliver what was just queued for the ticket, without waiting: the build never waits
  // on Linear or GitHub. A failed poke is only logged; the project's alarm delivers the rows later.
  private pokeTicketUpdates(projectId: string): void {
    const poke = this.hooks.ticketUpdates ?? ((id: string) => this.env.PROJECT_AGENT.getByName(id).deliverTicketUpdates(id));
    this.ctx.waitUntil(
      (async () => {
        try {
          await poke(projectId);
        } catch (err) {
          console.error("run.ticket_updates_poke_failed", { runId: this.kv.get<string>("runId"), error: describeError(err) });
        }
      })(),
    );
  }

  // ---------- From the user (or the ticket) ----------
  // A refusal comes back as a reply for the user; an error thrown here is a fault.

  /** The answer to the run's question: it joins the notes and the run is queued to resume. */
  async answer(text: string): Promise<RunReply> {
    if (!this.started()) return refused(NOT_STARTED);
    const run = await this.run();
    if (this.ended() || run.status !== "needs_you" || run.questionKind !== "ask") return refused("This run isn't waiting for an answer");
    this.kv.put("notes", [...(this.kv.get<Note[]>("notes") ?? []), { from: "user", text } satisfies Note]);
    await updateRun(this.db, run.id, { status: "queued", question: null, questionKind: null });
    await feed(this.host(), run, "user", `You answered: ${text}`);
    return ACCEPTED;
  }

  /**
   * Direction for the agent: delivered at its next round (never mid-round). A nudge from the ticket
   * (an edit or comment) is marked as such in prompts, where it is untrusted.
   */
  async nudge(text: string, from: Note["from"]): Promise<RunReply> {
    if (!this.started()) return refused(NOT_STARTED);
    if (this.ended()) return refused("This build has ended");
    this.kv.put("nudges",[...(this.kv.get<Note[]>("nudges") ?? []), { from, text } satisfies Note]);
    const run = await this.run();
    await updateRun(this.db, run.id, { nudges: (this.kv.get<Note[]>("nudges") ?? []).map((n) => n.text) });
    await feed(this.host(), run, from, from === "user" ? `Nudge from you: ${text}` : `Ticket updated: ${text}`);
    return ACCEPTED;
  }

  /** Raises the budget of a run paused on it (above what it has spent) and queues it to resume. */
  async raiseBudget(usd: number): Promise<RunReply> {
    if (!this.started()) return refused(NOT_STARTED);
    const run = await this.run();
    if (this.ended() || run.status !== "needs_you" || run.questionKind !== "budget") return refused("This run isn't waiting on its budget");
    if (!Number.isFinite(usd) || usd <= run.spentUsd) return refused(`The budget must be more than the $${run.spentUsd.toFixed(2)} already spent`);
    await updateRun(this.db, run.id, { budgetUsd: usd, status: "queued", question: null, questionKind: null });
    await feed(this.host(), run, "user", `Budget raised to $${usd.toFixed(2)}`);
    return ACCEPTED;
  }

  /**
   * The factory's budget has room again: a run paused on it is queued to resume (its own budget
   * unchanged). The Ledger asks again when it next starts a call, so a budget still reached pauses it
   * again.
   */
  async resumeFromFactoryBudget(): Promise<RunReply> {
    if (!this.started()) return refused(NOT_STARTED);
    const run = await this.run();
    if (this.ended() || run.status !== "needs_you" || run.questionKind !== "factory_budget") return refused("This run isn't waiting on the factory budget");
    await updateRun(this.db, run.id, { status: "queued", question: null, questionKind: null });
    await feed(this.host(), run, "phil", "Factory budget available again; resuming");
    return ACCEPTED;
  }

  /** The project was paused: a running build holds at its next round boundary. */
  async hold(): Promise<RunReply> {
    if (!this.started()) return refused(NOT_STARTED);
    if (this.ended() || this.kv.get<boolean>("hold")) return ACCEPTED;
    const run = await this.run();
    if (run.status !== "running") return ACCEPTED;
    this.kv.put("hold", true);
    await feed(this.host(), run, "phil", "Project paused; holding after this round");
    return ACCEPTED;
  }

  /** The project was resumed: a held run is queued again (a hold not yet taken effect is dropped). */
  async release(): Promise<void> {
    if (!this.kv.get<string>("runId")) return;
    this.kv.delete("hold");
    const run = await this.run();
    if (run.status === "held" && !this.ended()) await updateRun(this.db, run.id, { status: "queued" });
  }

  /**
   * Stops the run: no grant stays live (so no push and no model call from here on), and finishing up
   * (armed for now) kills Pi and every agent process, destroys the sandbox and frees the slot. It runs
   * nothing in the sandbox itself, so the project waiting on it isn't held up. A run whose PR is
   * already open isn't stopped: it ends pr_open.
   */
  async stop(reason: StopReason): Promise<void> {
    const step = this.kv.get<Step>("step");
    // A revision whose commit is on the PR ends pr_open too.
    if (step === undefined || this.ended() || this.kv.get("pr") || this.pushedRevision()) return;
    // All in storage before anything is awaited: no step can push or open a PR from here on.
    this.revokeGrants();
    this.kv.put("ending", { status: "stopped", outcome: STOP_OUTCOMES[reason], endedAt: this.now(), ...(reason === "user" ? { item: "stopped" } : {}) } satisfies Ending);
    this.kv.put("step", "finish" satisfies Step);
    this.kv.put("stopKill", true);
    await this.ctx.storage.setAlarm(this.now());
  }

  // ---------- For the sandbox's outbound handler ----------

  async outboundContext(): Promise<RunOutboundState> {
    const run = await this.run();
    const project = await getProject(this.db, run.projectId);
    if (!project) throw new Error(`project ${run.projectId} of run ${run.id} not found`);
    // Ended in the database (stopped by the project when it couldn't reach this agent): no grant is
    // honoured, whatever storage still holds, until finishing up revokes them.
    const live = !TERMINAL_STATUSES.has(run.status);
    return {
      repo: project.repo,
      registries: registryHosts(project),
      roundToken: live ? (this.kv.get<string>("roundToken") ?? null) : null,
      pushBranch: live ? (this.kv.get<string>("pushBranch") ?? null) : null,
      pushSha: live ? (this.kv.get<string>("pushSha") ?? null) : null,
      pushFrom: live ? (this.kv.get<string>("pushFrom") ?? null) : null,
      // The model Pi's current round was launched with; the project's setting outside a round.
      buildModel: this.kv.get<string>("roundModel") ?? modelFor("build", project.settings),
      budgetLeftUsd: run.budgetUsd - run.spentUsd,
    };
  }

  /**
   * What this run's plan kept, for a revision of the PR it opened: its goal (the task) and its install
   * and check commands. Null when it has no plan (it never got that far, or wasn't started).
   */
  async planCheck(): Promise<PriorPlan | null> {
    const plan = this.kv.get<Plan>("plan");
    return plan ? { task: plan.task, installCommand: plan.installCommand, checkCommand: plan.checkCommand } : null;
  }

  /** The run's budget left right now (budget minus what its model calls have cost so far). */
  async budgetLeftUsd(): Promise<number> {
    const run = await this.run();
    return run.budgetUsd - run.spentUsd;
  }

  /**
   * Holds `estimateUsd` for one of the sandbox's model calls. Refused as busy with
   * MAX_MODEL_CALLS_IN_FLIGHT already held, and for the budget when what is spent plus what is held
   * plus this call's estimate would pass it (or the spend alone has reached it). Holds outlive the
   * round that took them: a call still streaming keeps counting until it settles or expires. The slot
   * is taken before anything is awaited, so concurrent calls can't both see room for one; a
   * reservation never settled lets go after MODEL_CALL_HOLD_MS.
   *
   * Only once the run's own checks pass does the call hold money with the factory's Ledger too. A
   * refusal (kv factoryRefusal, read at the round's end) is factory_budget; a Ledger that can't be
   * reached is unavailable (retryable, never a budget stop). Either way the run's hold goes, so its
   * slot isn't kept by a call that never went out.
   *
   * Each Ledger hold ends exactly once: whichever of recordAgentCall (settle), releaseModelCall
   * (release) or the run hold's expiry (release) takes the entry out of kv modelCalls first, which is
   * synchronous, ends it; the others find nothing.
   */
  async reserveModelCall(estimateUsd: number): Promise<ModelCallReservation> {
    const now = this.now();
    const held: Record<string, InFlightCall> = {};
    const expired: string[] = [];
    for (const [key, c] of Object.entries(this.kv.get<Record<string, InFlightCall>>("modelCalls") ?? {})) {
      if (c.expiresAt > now) held[key] = c;
      else if (c.ledgerId) expired.push(c.ledgerId);
    }
    if (Object.keys(held).length >= MAX_MODEL_CALLS_IN_FLIGHT) {
      this.kv.put("modelCalls", held);
      await this.releaseLedgerHolds(expired);
      return { ok: false, reason: "busy" };
    }
    const reserved = Object.values(held).reduce((sum, c) => sum + c.usd, 0);
    const id = crypto.randomUUID();
    const usd = Number.isFinite(estimateUsd) && estimateUsd >= 0 ? estimateUsd : 0;
    this.kv.put("modelCalls", { ...held, [id]: { usd, expiresAt: now + MODEL_CALL_HOLD_MS } satisfies InFlightCall });
    await this.releaseLedgerHolds(expired);
    let run: Run;
    try {
      run = await this.run();
    } catch (err) {
      this.releaseHeld(id);
      throw err;
    }
    if (run.spentUsd >= run.budgetUsd || run.spentUsd + reserved + usd > run.budgetUsd) {
      this.releaseHeld(id);
      // The round's end reads this: a round that then fails pauses on the budget (steps.ts).
      this.kv.put("budgetRefused", true);
      return { ok: false, reason: "budget" };
    }

    let ledgerHold: LedgerReservation;
    try {
      ledgerHold = await this.ledger.reserve(usd, { projectId: run.projectId, itemId: run.itemId, runId: run.id });
    } catch (err) {
      // For Phil's developers. The call doesn't go out (fail closed); Pi sees a 429 and tries again. The
      // round's end reads the marker: a round that then fails is run again, not failed (steps.ts).
      console.error("run.ledger_reserve_failed", { runId: run.id, error: describeError(err) });
      this.releaseHeld(id);
      this.kv.put("ledgerUnavailable", true);
      return { ok: false, reason: "unavailable" };
    }
    if (!ledgerHold.ok) {
      this.releaseHeld(id);
      const { limit, spentUsd, limitUsd, resetsAt, timezone } = ledgerHold;
      // The round's end reads this: a round that then fails pauses on the factory budget (steps.ts).
      this.kv.put("factoryRefusal", { limit, spentUsd, limitUsd, resetsAt, timezone } satisfies Refusal);
      return { ok: false, reason: "factory_budget" };
    }
    const calls = { ...this.kv.get<Record<string, InFlightCall>>("modelCalls") };
    const call = calls[id];
    if (!call) {
      // The run's hold expired while the Ledger was answering: nothing would end the Ledger's hold.
      await this.releaseLedgerHolds([ledgerHold.id]);
      this.kv.put("ledgerUnavailable", true);
      return { ok: false, reason: "unavailable" };
    }
    this.kv.put("modelCalls", { ...calls, [id]: { ...call, ledgerId: ledgerHold.id } satisfies InFlightCall });
    return { ok: true, id };
  }

  /** Lets go of a model call's reservation (its call failed: nothing to record), and its Ledger hold. */
  async releaseModelCall(reservation: string): Promise<void> {
    const call = this.releaseHeld(reservation);
    if (call?.ledgerId) await this.releaseLedgerHolds([call.ledgerId]);
  }

  /**
   * Records a model call the sandbox made, then lets go of its reservation and settles its Ledger hold
   * with what it cost. The model_calls row is written first: the Ledger replaces its spend with the D1
   * sum from time to time, and a settle that landed before its row would drop out of spend until then.
   */
  async recordAgentCall(u: AgentCallUsage, reservation: string): Promise<void> {
    const run = await this.run();
    await recordModelCall(this.db, { runId: run.id, itemId: run.itemId, step: "build", ...u });
    const call = this.releaseHeld(reservation);
    if (!call?.ledgerId) return;
    try {
      await this.ledger.settle(call.ledgerId, u.costUsd);
    } catch (err) {
      // For Phil's developers. The cost is in D1: the Ledger's recompute counts it, and its hold expires.
      console.error("run.ledger_settle_failed", { runId: run.id, holdId: call.ledgerId, error: describeError(err) });
    }
  }

  // Takes a model call's reservation out of kv modelCalls (synchronously), returning it if it was there.
  private releaseHeld(id: string): InFlightCall | undefined {
    const held = { ...this.kv.get<Record<string, InFlightCall>>("modelCalls") };
    const call = held[id];
    if (!call) return undefined;
    delete held[id];
    this.kv.put("modelCalls", held);
    return call;
  }

  // Releases Ledger holds whose run hold is gone. Best effort: a hold the Ledger doesn't hear about
  // expires there after MODEL_CALL_HOLD_MS.
  private async releaseLedgerHolds(ids: string[]): Promise<void> {
    for (const holdId of ids) {
      try {
        await this.ledger.release(holdId);
      } catch (err) {
        console.error("run.ledger_release_failed", { runId: this.kv.get<string>("runId"), holdId, error: describeError(err) });
      }
    }
  }

  private get ledger(): LedgerPort {
    return this.hooks.ledger ?? ledgerFor(this.env);
  }

  // ---------- Stepping ----------

  /**
   * Advances the run by one step. Never throws: an unexpected error re-arms the alarm, every RETRY_MS
   * up to MAX_RETRIES times in a row. Past that, Phil lets go of the run (loseTrack) and retries
   * finishing it up hourly, until the database answers again.
   */
  override async alarm(): Promise<void> {
    try {
      await this.advance();
      this.kv.delete("retries");
    } catch (err) {
      // For Phil's developers. The step that was due runs again; steps are safe to replay.
      const retries = (this.kv.get<number>("retries") ?? 0) + 1;
      this.kv.put("retries", retries);
      const runId = this.kv.get<string>("runId");
      if (retries <= MAX_RETRIES) {
        console.error("run.alarm_failed", { runId, retry: retries, error: describeError(err) });
        await this.ctx.storage.setAlarm(this.now() + RETRY_MS);
        return;
      }
      console.error("run.alarm_failing", { runId, retry: retries, error: describeError(err) });
      try {
        if (runId) await this.loseTrack(runId);
      } finally {
        await this.ctx.storage.setAlarm(this.now() + SLOW_RETRY_MS);
      }
    }
  }

  /**
   * Phil can't drive the run any more: no grant stays live, the sandbox goes (best effort), and the
   * run ends as lost (or as pr_open when its PR is already open), applied by finish whenever the
   * database answers. An ending already recorded is kept.
   */
  private async loseTrack(runId: string): Promise<void> {
    this.revokeGrants();
    if (!this.ended()) {
      const pr = this.kv.get<{ number: number; url: string }>("pr");
      const pushed = this.pushedRevision();
      this.kv.put("ending", pr ? prEnding(pr, this.now()) : pushed ? pushedEnding(pushed, this.now()) : ({ status: "failed", outcome: LOST, endedAt: this.now() } satisfies Ending));
      this.kv.put("step", "finish" satisfies Step);
    }
    await this.destroySandbox(runId);
  }

  private async advance(): Promise<void> {
    const runId = this.kv.get<string>("runId");
    if (!runId) return;
    const step = this.kv.get<Step>("step") ?? "setup";
    if (step === "done") return;
    const run = await getRun(this.db, runId);
    const item = run && (await getItem(this.db, run.itemId));
    const project = run && (await getProject(this.db, run.projectId));
    if (!run || !item || !project) return this.missing(runId, run, item);
    if (this.kv.get<string>("starting") && !this.ended()) {
      // A start whose writes didn't all go through: complete it, then step on with the run as it is now.
      await this.applyStart();
      return this.advance();
    }
    const ctx: StepCtx = { run, item, project, sandbox: this.sandbox(run.id) };
    if (step !== "pause" && step !== "finish") {
      if (TERMINAL_STATUSES.has(run.status)) {
        // Ended from outside: only finishing up is left.
        if (!this.kv.get<Ending>("ending")) this.kv.put("ending", { status: run.status, outcome: run.outcome ?? "", endedAt: run.endedAt ?? this.now() });
        this.kv.put("step", "finish" satisfies Step);
      } else if (run.status !== "running") {
        // Paused or queued: nothing to do until start() is called again.
        return;
      } else {
        try {
          if (!(await recoverLostSandbox(this.host(), ctx, step))) await runStep(this.host(), step, ctx);
          this.kv.delete("stepRetries");
        } catch (err) {
          if (await this.retryStep(ctx, err)) return;
          await this.fail(ctx, err);
        }
      }
    }
    if (this.kv.get<Step>("step") === "pause") await this.applyPause(ctx);
    if (this.kv.get<Step>("step") === "finish") await this.finish(ctx);
  }

  // ---------- Pauses ----------

  // Records the pause and makes applying it the next thing, before touching the database (as end does).
  private async pause(p: Pause): Promise<void> {
    if (this.ended()) return; // stopped meanwhile
    this.revokeGrants();
    this.kv.put("pausing", p);
    this.kv.put("step", "pause" satisfies Step);
  }

  // Each part is safe to repeat: the status is (re)applied, the feed line and the notification run once.
  // Sends the user an email about the run without waiting for it: the run never waits on mail, and a
  // mail failure (notify itself never throws; a test hook might) is only logged.
  private notifyUser(e: NotifyEvent): void {
    const send = this.hooks.notify ?? ((event: NotifyEvent) => notify(notifierFor(this.env), event));
    this.ctx.waitUntil(
      (async () => {
        try {
          await send(e);
        } catch (err) {
          console.error("run.notify_failed", { runId: this.kv.get<string>("runId"), kind: e.kind, error: describeError(err) });
        }
      })(),
    );
  }

  private async applyPause({ run, item, sandbox }: StepCtx): Promise<void> {
    const p = this.kv.get<Pause>("pausing");
    if (!p) throw new Error("the run has no pause to apply");
    // Pauses come between rounds, so Pi is already gone; this only matters if one never ended.
    const pgid = this.kv.get<number>("piPgid");
    if (pgid !== undefined) {
      await sandbox.exec(killGroup(pgid), { cwd: "/", timeoutS: 30, login: false });
      this.kv.delete("piPgid");
    }
    if (!this.kv.get<boolean>("pauseFed")) {
      if (p.kind === "ask") await feed(this.host(), run, "phil", `Asked you: ${p.question}`);
      if (p.kind === "budget") await feed(this.host(), run, "phil", p.question ?? "Budget reached");
      if (p.kind === "factory_budget") await feed(this.host(), run, "phil", p.question ?? "Factory budget reached");
      // The ticket's comment is queued before the count and the marker are written: a replay that finds
      // neither takes the same number, and the key keeps the comment from being queued twice. A
      // revision's pause tells the ticket nothing (its ticket hears only that it was queued and how it ended).
      const n = (this.kv.get<number>("pauses") ?? 0) + 1;
      if (run.kind !== "revision") {
        await enqueueTicketUpdates(this.db, item, needsYouUpdates(run.id, n, p.question ?? "your input", item.id), this.now());
        this.pokeTicketUpdates(run.projectId);
      }
      // The count and the marker are written together (nothing awaited between), so a replayed pause
      // neither takes a second number nor sends a second email.
      this.kv.put("pauses", n);
      this.kv.put("pauseFed", true);
      // No email for a revision's pause either: the chat that asked hears of it.
      if (run.kind !== "revision") {
        this.notifyUser({ kind: "needs_you", runId: run.id, n, itemId: item.id, title: item.title, reason: p.question ?? "Phil is waiting on you" });
      }
    }
    // Answered (or released) and started again during an earlier try at this pause: the run is running
    // again and holds the slot, so a replay neither puts the pause back over it nor frees the slot.
    if (!this.kv.get<boolean>("resumeRequested")) {
      // Only over `running`: a stop the project wrote to the database meanwhile (it couldn't reach this
      // agent), or an answer already given on a replay, isn't overwritten.
      await updateRun(this.db, run.id, { status: p.status, question: p.question, questionKind: p.kind }, ["running"]);
      const fresh = await getRun(this.db, run.id);
      if (fresh && TERMINAL_STATUSES.has(fresh.status) && !this.ended()) {
        // Ended from outside: finishing up (next, in this alarm) applies that ending and frees the slot.
        this.revokeGrants();
        this.kv.put("ending", { status: fresh.status, outcome: fresh.outcome ?? "", endedAt: fresh.endedAt ?? this.now() } satisfies Ending);
        this.kv.put("step", "finish" satisfies Step);
        return;
      }
      await this.releaseSlot(run);
    }
    if (this.kv.get<Step>("step") !== "pause") return; // stopped meanwhile: finishing up is armed
    this.kv.put("step", p.resume);
    // Any pause gives up the slot, so a hold pending for a paused project has nothing left to do.
    for (const key of ["pausing", "pauseFed", "hold"]) this.kv.delete(key);
    if (this.kv.get<boolean>("resumeRequested")) {
      // Answered and started again while this pause was being applied: resume now.
      this.kv.delete("resumeRequested");
      await this.ctx.storage.setAlarm(this.now());
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  // ---------- Endings ----------

  /**
   * A passing error inside a step (the sandbox or the database hiccuping): the step runs again after
   * RETRY_MS, up to MAX_RETRIES times in a row (kv stepRetries, cleared when a step goes through), each
   * time with a feed line. True when a retry is armed. Errors that are the run's verdict (RunFailure),
   * a refused budget (the run's or the factory's) and Phil's own judge (which has retried already)
   * aren't retried, nor is anything once the run is ending or past the cap. A Ledger that couldn't be
   * reached (FactoryBudgetUnavailableError) is a passing error like any other.
   */
  private async retryStep(ctx: StepCtx, err: unknown): Promise<boolean> {
    if (err instanceof RunFailure || err instanceof BudgetReachedError || err instanceof FactoryBudgetError || err instanceof JudgeError) return false;
    if (this.ended() || this.kv.get("pr")) return false;
    const tries = (this.kv.get<number>("stepRetries") ?? 0) + 1;
    if (tries > MAX_RETRIES) {
      this.kv.delete("stepRetries");
      return false;
    }
    // For Phil's developers. The step that was due runs again; steps are safe to replay.
    console.error("run.step_failed", { runId: ctx.run.id, step: this.kv.get<Step>("step"), retry: tries, error: describeError(err) });
    this.kv.put("stepRetries", tries);
    await this.ctx.storage.setAlarm(this.now() + RETRY_MS);
    await feed(this.host(), ctx.run, "error", `Hit a problem, trying again (${tries}/${MAX_RETRIES})`);
    return true;
  }

  private async fail(ctx: StepCtx, err: unknown): Promise<void> {
    if (this.ended()) {
      // Already ended; finishing up carries on (and retries) on its own.
      console.error("run.error_after_end", { runId: ctx.run.id, outcome: outcomeOf(err) });
      return;
    }
    if (this.kv.get("pr") || this.pushedRevision()) {
      // The PR is open (a build's), or a revision's commit is on it: the run must not be marked failed.
      // The pr step records it on its next try (the alarm's retry).
      console.error("run.error_after_pr_opened", { runId: ctx.run.id, outcome: outcomeOf(err) });
      throw err;
    }
    const step = this.kv.get<Step>("step") ?? "setup";
    if (err instanceof BudgetReachedError) {
      // Phil's own model call was refused: wait for a raise, then run the step again.
      return this.pause({ status: "needs_you", kind: "budget", question: budgetQuestion(ctx.run.budgetUsd), resume: step });
    }
    if (err instanceof FactoryBudgetError) {
      // The factory's budget refused Phil's own model call: wait for it to have room, then run the step again.
      return this.pause({ status: "needs_you", kind: "factory_budget", question: refusalText(err.refusal, "paused"), resume: step });
    }
    const outcome = outcomeOf(err);
    // The first write: if it fails, the alarm re-arms and the step is replayed.
    await feed(this.host(), ctx.run, "error", outcome);
    this.revokeGrants();
    await this.end(ctx, "failed", outcome);
  }

  // Records the ending and makes finishing up the next step, before touching the database: finish
  // applies it (to the run and the item) and is retried until it is done, so an ending half-written to
  // the database can't strand the run. A run already ending (stopped) keeps its ending, unless its PR
  // opened meanwhile.
  private async end({ run }: StepCtx, status: "failed" | "pr_open", outcome: string): Promise<void> {
    if (this.ended() && status !== "pr_open") return;
    const now = this.now();
    this.kv.put("ending", { status, outcome, endedAt: now, stageTimes: closeStage(run, now) } satisfies Ending);
    this.revokeGrants();
    this.kv.put("step", "finish" satisfies Step);
    await this.ctx.storage.setAlarm(this.now());
  }

  // The run, its item or its project is gone from the database: nothing left to drive. No grant stays
  // live and the sandbox goes; a run not yet ended ends as lost (its item failed), or as pr_open when
  // its PR is open; the project hears it finished. Not retried unless these writes fail.
  private async missing(runId: string, run: Run | null, item: Item | null): Promise<void> {
    console.error("run.missing", { runId, run: !!run, item: !!item });
    this.revokeGrants();
    await this.destroySandbox(runId);
    if (run && !TERMINAL_STATUSES.has(run.status)) {
      const now = this.now();
      const pr = this.kv.get<{ number: number; url: string }>("pr");
      if (pr) {
        await updateRun(this.db, run.id, {
          ...prEnding(pr, now),
          stageTimes: closeStage(run, now),
          prNumber: pr.number,
          prUrl: pr.url,
          ...(item ? { draft: item.path === "high_risk" } : {}),
        });
      } else {
        await updateRun(this.db, run.id, { status: "failed", outcome: LOST, endedAt: now, stageTimes: closeStage(run, now) });
      }
      // A revision's item goes back to its open PR.
      if (item && run.kind === "revision") await setItemStateFrom(this.db, item.id, "building", "pr_open");
      else if (item) await setItemStateUnlessDropped(this.db, item.id, pr ? "pr_open" : "failed");
    }
    if (run) await this.releaseSlot(run);
    this.kv.put("step", "done" satisfies Step);
    await this.ctx.storage.deleteAlarm();
  }

  // Each part is safe to repeat: the ending is (re)applied, and the comment, the feed line and the
  // notification run once (markers).
  private async finish(ctx: StepCtx): Promise<void> {
    const { run, item, project, sandbox } = ctx;
    const host = this.host();
    const ending = this.kv.get<Ending>("ending");
    const pr = this.kv.get<{ number: number; url: string }>("pr");
    if (this.kv.get<boolean>("stopKill")) {
      // Stopped: Pi and every agent process go before anything else (the run's status still says
      // whether it was running; a paused run's sandbox is asleep and isn't woken for this).
      if (run.status === "running") await this.killAgent(run, sandbox);
      this.kv.delete("stopKill");
    }
    if (ending) {
      await updateRun(this.db, run.id, {
        status: ending.status,
        outcome: ending.outcome,
        endedAt: ending.endedAt,
        question: null,
        questionKind: null,
        // An ending recorded without the run at hand (derived, stopped, or lost) closes the stage now.
        stageTimes: ending.stageTimes ?? closeStage(run, ending.endedAt),
        ...(ending.status === "pr_open" && pr ? { prNumber: pr.number, prUrl: pr.url, prState: "open" as const, draft: item.path === "high_risk" } : {}),
      });
      // A run stopped because the ticket closed or lost its label (the project drops the item), or
      // replaced by a retry (the item is the new attempt's): the item is left alone. So is an item that
      // has a later attempt already, however this one ended. A dropped item stays dropped whatever the
      // ending. A revision's item goes back to pr_open however it ended, if it is still building (not
      // dropped, nor moved on by the PR's merge or close).
      const revision = run.kind === "revision";
      const itemState = revision ? "pr_open" : ending.status === "failed" || ending.status === "pr_open" ? ending.status : ending.item;
      const latest = itemState ? await latestRun(this.db, item.id) : null;
      if (itemState && (!latest || latest.attempt <= run.attempt)) {
        if (revision) await setItemStateFrom(this.db, item.id, "building", "pr_open");
        else await setItemStateUnlessDropped(this.db, item.id, itemState);
      }
    }
    // Queued for the ticket (never posted from here): the project delivers them. A revision queues none
    // of the build's updates and sends none of its emails: the project tells the ticket (and the chat)
    // how it went, once it hears (releaseSlot).
    let queued = false;
    if (ending?.status === "pr_open" && run.kind !== "revision") {
      if (pr && !this.kv.get<boolean>("prQueued")) {
        await enqueueTicketUpdates(this.db, item, prOpenedUpdates(run.id, pr.url), this.now());
        this.kv.put("prQueued", true);
        queued = true;
      }
      if (pr && !this.kv.get<boolean>("prFeed")) {
        await feed(host, run, "phil", `PR #${pr.number} opened`);
        this.kv.put("prFeed", true);
      }
      if (pr && !this.kv.get<boolean>("prNotified")) {
        this.kv.put("prNotified", true);
        this.notifyUser({ kind: "pr_opened", runId: run.id, itemId: item.id, title: item.title, prUrl: pr.url });
      }
    }
    const buildFailed = ending?.status === "failed" && run.kind !== "revision";
    if (buildFailed && !this.kv.get<boolean>("failQueued")) {
      const updates = buildFailedUpdates(run.id, ending.outcome, item.id, failureSetting(project));
      if (updates.length > 0) await enqueueTicketUpdates(this.db, item, updates, this.now());
      this.kv.put("failQueued", true);
      queued = updates.length > 0;
    }
    if (queued) this.pokeTicketUpdates(run.projectId);
    if (buildFailed && !this.kv.get<boolean>("failNotified")) {
      this.kv.put("failNotified", true);
      this.notifyUser({ kind: "build_failed", runId: run.id, itemId: item.id, title: item.title, outcome: ending.outcome });
    }
    this.revokeGrants();
    await this.destroySandbox(run.id, sandbox);
    await this.releaseSlot(run, this.revisionEnded(run, ending));
    this.kv.put("step", "done" satisfies Step);
    await this.ctx.storage.deleteAlarm();
  }

  /**
   * Tells the project the run gave up its build slot, once per time it held one (kv holdsSlot: set on
   * start and on resume, cleared here). A run paused or queued already gave it up, so an ending then
   * doesn't free it again.
   *
   * A revision's ending (`ended`) is told once whether or not the run held the slot (kv
   * revisionReported), and must get through: a failure throws, and finishing up is tried again.
   */
  private async releaseSlot(run: Run, ended?: RevisionEnded): Promise<void> {
    if (ended && !this.kv.get<boolean>("revisionReported")) {
      await this.finished(run.projectId, ended);
      this.kv.put("revisionReported", true);
      this.kv.delete("holdsSlot");
      return;
    }
    if (!this.kv.get<boolean>("holdsSlot")) return;
    this.kv.delete("holdsSlot");
    await this.notifyFinished(run);
  }

  private finished(projectId: string, ended?: RevisionEnded): Promise<void> {
    if (this.hooks.onFinished) return this.hooks.onFinished(projectId, ended);
    return this.env.PROJECT_AGENT.getByName(projectId).runFinished(projectId, ended);
  }

  private async notifyFinished(run: Run): Promise<void> {
    try {
      await this.finished(run.projectId);
    } catch (err) {
      // The run is over (or paused) either way; the project picks up its next build on its own next pass.
      console.error("run.finished_notify_failed", { runId: run.id, error: describeError(err) });
    }
  }

  // ---------- Helpers ----------

  /** A revision's commit, once its push went through (it is on the PR); else null. */
  private pushedRevision(): string | null {
    if (!this.kv.get<Revision>("revision") || !this.kv.get<boolean>("pushed")) return null;
    return this.kv.get<string>("commitSha") ?? null;
  }

  /**
   * How a revision ended, for the project (runFinished), from the ending finish applies; undefined for a
   * build. A commit on the PR is "pushed" whatever ended the run after it.
   */
  private revisionEnded(run: Run, ending: Ending | undefined): RevisionEnded | undefined {
    if (run.kind !== "revision" || !ending || run.prNumber === null) return undefined;
    const revision = this.kv.get<Revision>("revision");
    const base = {
      runId: run.id,
      itemId: run.itemId,
      attempt: run.attempt,
      prNumber: run.prNumber,
      instruction: revision?.instruction ?? "",
      chatId: revision?.chatId ?? "",
    };
    const sha = this.pushedRevision();
    if (sha) {
      const summary = this.kv.get<string>("summary");
      return { ...base, outcome: "pushed", sha, ...(summary ? { summary } : {}) };
    }
    if (ending.status === "pr_open") return { ...base, outcome: "no_changes" };
    return { ...base, outcome: ending.status === "stopped" ? "stopped" : "failed", reason: ending.outcome };
  }

  /** Finishing up (or done): the run has ended. */
  private ended(): boolean {
    return ended({ kv: this.kv });
  }

  private started(): boolean {
    return this.kv.get<string>("runId") !== undefined;
  }

  // Kills Pi's process group and sweeps every agent process. Best effort: the sandbox is destroyed next.
  private async killAgent(run: Run, sandbox: SandboxClient): Promise<void> {
    const pgid = this.kv.get<number>("piPgid");
    try {
      if (pgid !== undefined) await sandbox.exec(killGroup(pgid), { cwd: "/", timeoutS: 30, login: false });
      this.kv.delete("piPgid");
      await sandbox.exec(SWEEP_COMMAND, { cwd: "/", timeoutS: SWEEP_TIMEOUT_S, login: false });
    } catch (err) {
      console.error("run.stop_kill_failed", { runId: run.id, error: describeError(err) });
    }
  }

  // The run must not go on (its item was dropped, or it was stopped in the database because its agent
  // couldn't be reached): it ends stopped, with no push or PR from here, and the item left alone.
  private async abandon(outcome: string): Promise<void> {
    if (this.ended()) return;
    this.revokeGrants();
    this.kv.put("ending", { status: "stopped", outcome, endedAt: this.now() } satisfies Ending);
    this.kv.put("step", "finish" satisfies Step);
    await this.ctx.storage.setAlarm(this.now());
  }

  private async destroySandbox(runId: string, sandbox: SandboxClient = this.sandbox(runId)): Promise<void> {
    try {
      await sandbox.destroy();
    } catch (err) {
      // For Phil's developers: the container outlives the run until its inactivity timeout.
      console.error("run.sandbox.destroy_failed", { runId, error: describeError(err) });
    }
  }

  /** What the sandbox may do through the outbound handler: call models (round token), push (pushBranch, pushSha, pushFrom). */
  private revokeGrants(): void {
    this.kv.delete("roundToken");
    this.kv.delete("pushBranch");
    this.kv.delete("pushSha");
    this.kv.delete("pushFrom");
  }

  // Stores the next step and arms the alarm for it. A run already finishing (stopped while a step was
  // working) stays finishing.
  private async next(step: Step, delayMs = 0): Promise<void> {
    if (this.ended()) return;
    this.kv.put("step", step);
    await this.ctx.storage.setAlarm(this.now() + delayMs);
  }

  // What the steps see of the agent. Built here, not as public methods, so none of it is reachable by RPC.
  private host(): RunHost {
    return {
      db: this.db,
      kv: this.kv,
      now: () => this.now(),
      judge: this.hooks.judge ?? { plan: judgeModule.plan, review: judgeModule.review },
      github: this.hooks.github ?? githubPrClient(this.env),
      adapter: (project: Project) => (this.hooks.adapter ? this.hooks.adapter() : adapterFor(this.env, project)),
      judgeDeps: (run: Run, item: Item, project: Project) => this.judgeDeps(run, item, project),
      priorPlan: (run: Run) => this.priorPlan(run),
      next: (step: Step, delayMs?: number) => this.next(step, delayMs),
      end: (ctx: StepCtx, status: "failed" | "pr_open", outcome: string) => this.end(ctx, status, outcome),
      pause: (p: Pause) => this.pause(p),
      abandon: (outcome: string) => this.abandon(outcome),
    };
  }

  private async judgeDeps(run: Run, item: Item, project: Project): Promise<RunJudgeDeps> {
    return {
      env: this.env,
      db: this.db,
      project,
      tag: { item: item.id },
      runId: run.id,
      budgetLeftUsd: () => this.budgetLeftUsd(),
      phil: { commentIds: await philCommentIds(this.db, item.id) },
      ledger: this.ledger,
    };
  }

  // What the plan of the build that opened the revision's PR kept (the item's latest build with that PR,
  // else its latest build), through that run's agent (planCheck); null when there is none. A failure to
  // ask is a passing error: the step runs again.
  private async priorPlan(run: Run): Promise<PriorPlan | null> {
    const builds = (await listRuns(this.db, run.itemId)).filter((r) => r.kind === "build" && r.id !== run.id);
    const opened = builds.filter((r) => r.prNumber !== null && r.prNumber === run.prNumber).at(-1) ?? builds.at(-1);
    if (!opened) return null;
    const agent = this.hooks.runAgent ? this.hooks.runAgent(opened.id) : this.env.RUN_AGENT.getByName(opened.id);
    return agent.planCheck();
  }

  private sandbox(runId: string): SandboxClient {
    return this.hooks.sandbox ? this.hooks.sandbox() : sandboxFor(this.env, runId);
  }

  /** The run's ID; throws for a run agent that was never started. */
  private requireStarted(): string {
    const runId = this.kv.get<string>("runId");
    if (!runId) throw new Error(NOT_STARTED);
    return runId;
  }

  private async run(): Promise<Run> {
    const runId = this.requireStarted();
    const run = await getRun(this.db, runId);
    if (!run) throw new Error(`run ${runId} not found`);
    return run;
  }
}
