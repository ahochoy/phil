// The RunAgent: one Durable Object per build run (named by the run ID). It drives one build attempt as a
// state machine stepped by its alarm, one step per alarm, so nothing holds the project's serial chain.
// The steps themselves are in steps.ts; this is the shell: starting, stepping, and the endings.
//
// Every terminal state is first recorded in storage with the stage closed (end), and the sandbox's
// grants (round token, push) are revoked; then finishing up (finish), a step of its own retried until
// done, sets the run's status, outcome and end time and the item's state, posts the "PR opened"
// comment and feed line on a PR, destroys the sandbox (a retry starts from a fresh one), and calls
// onFinished once so the project can start its next build. A run found not running at a step other
// than finish (stopped from outside) goes straight to finish.
//
// Alarms run at least once. An error a step throws ends the run as failed, unless a PR is already open
// (then the step is retried). An error outside a step (loading the run, recording the failure itself)
// re-arms the alarm after RETRY_MS, up to MAX_RETRIES times in a row. Past that (the database is likely
// down), Phil lets go: grants revoked, sandbox destroyed, the run's ending recorded as lost (pr_open if
// its PR is open), and finishing up retried hourly until the database answers. A run, item or project
// that no longer exists ends the run as lost straight away, with no retry.
//
// Plan questions and review "ask" end the run for now; Task 7 turns them into a "Needs you" pause.
//
// It also answers what the sandbox's outbound handler needs: the repo, the registries, the current round
// token and push branch, the budget left, and recording a model call Pi made.
import { DurableObject } from "cloudflare:workers";
import { type Item, type Project, type Run, getItem, getProject, getRun, philCommentIds, recordModelCall, registryHosts, setItem, updateRun } from "../db/repo";
import { type SqlDb, d1Sql } from "../db/sql";
import type { Env } from "../env";
import * as judgeModule from "../judge/judge";
import { BudgetReachedError, JudgeError, type Note, type RunJudgeDeps } from "../judge/judge";
import { describeError } from "../model/client";
import { adapterFor } from "../project-agent";
import type { TicketAdapter } from "../tickets/types";
import { type PrClient, githubPrClient } from "./github-pr";
import type { AgentCallUsage } from "./outbound";
import { type SandboxClient, sandboxFor } from "./sandbox";
import { type JudgeFns, type RunHost, RunFailure, type Step, type StepCtx, STAGE_NAMES, comment, feed, runStep } from "./steps";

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
  onFinished?: (projectId: string) => Promise<void>;
};

/** What SandboxOutbound reads from the run agent to build an OutboundCtx. */
export type RunOutboundState = {
  repo: string;
  registries: string[];
  roundToken: string | null;
  pushBranch: string | null;
  /** The one commit the push may create pushBranch at. */
  pushSha: string | null;
  budgetLeftUsd: number;
};

/** How a run ended, recorded before finish applies it. */
type Ending = { status: Run["status"]; outcome: string; endedAt: number; stageTimes?: Run["stageTimes"] };

const RETRY_MS = 30_000;
// Consecutive failed alarms before the agent stops retrying (about 10 minutes at RETRY_MS).
const MAX_RETRIES = 20;
// Past MAX_RETRIES (the database is likely down): finishing up is retried this often, indefinitely.
const SLOW_RETRY_MS = 3600_000;
const OUTCOME_CHARS = 500;
const LOST = "Phil lost track of this run";

/** The run's stage times with its current stage closed at `at` (if it is open). */
function closeStage(run: Run, at: number): Run["stageTimes"] {
  const stageTimes = { ...run.stageTimes };
  const current = stageTimes[run.stage];
  if (current && current.end === undefined) stageTimes[run.stage] = { ...current, end: at };
  return stageTimes;
}

function outcomeOf(err: unknown): string {
  if (err instanceof RunFailure) return err.outcome;
  if (err instanceof BudgetReachedError) return "Budget reached";
  if (err instanceof JudgeError) return `Phil's ${err.step} step failed: ${err.message}`.slice(0, OUTCOME_CHARS);
  return `Run failed: ${describeError(err)}`.slice(0, OUTCOME_CHARS);
}

export class RunAgent extends DurableObject<Env> {
  // Test seams.
  hooks: RunHooks = {};

  private get db(): SqlDb {
    return this.hooks.db ?? d1Sql(this.env.DB);
  }

  private get kv(): SyncKvStorage {
    return this.ctx.storage.kv;
  }

  private now(): number {
    return (this.hooks.now ?? Date.now)();
  }

  /** Starts the run: marks it running (and its item building) and schedules the first step now. */
  async start(runId: string): Promise<void> {
    if (this.kv.get<Step>("step") !== undefined) return; // already started
    this.kv.put("runId", runId);
    const run = await this.run();
    const now = this.now();
    await updateRun(this.db, runId, { status: "running", startedAt: now, stage: "setup", stageTimes: { setup: { start: now } } });
    await setItem(this.db, run.itemId, { state: "building" });
    await feed(this.host(), run, "phil", `Stage: ${STAGE_NAMES.setup}`);
    this.kv.put("notes", [] satisfies Note[]);
    await this.next("setup");
  }

  async outboundContext(): Promise<RunOutboundState> {
    const run = await this.run();
    const project = await getProject(this.db, run.projectId);
    if (!project) throw new Error(`project ${run.projectId} of run ${run.id} not found`);
    return {
      repo: project.repo,
      registries: registryHosts(project),
      roundToken: this.kv.get<string>("roundToken") ?? null,
      pushBranch: this.kv.get<string>("pushBranch") ?? null,
      pushSha: this.kv.get<string>("pushSha") ?? null,
      budgetLeftUsd: run.budgetUsd - run.spentUsd,
    };
  }

  /** The run's budget left right now (budget minus what its model calls have cost so far). */
  async budgetLeftUsd(): Promise<number> {
    const run = await this.run();
    return run.budgetUsd - run.spentUsd;
  }

  async recordAgentCall(u: AgentCallUsage): Promise<void> {
    const run = await this.run();
    await recordModelCall(this.db, { runId: run.id, itemId: run.itemId, step: "build", ...u });
  }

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
    const step = this.kv.get<Step>("step");
    if (step !== "finish" && step !== "done") {
      const pr = this.kv.get<{ number: number; url: string }>("pr");
      const ending: Ending = pr
        ? { status: "pr_open", outcome: `PR #${pr.number} opened`, endedAt: this.now() }
        : { status: "failed", outcome: LOST, endedAt: this.now() };
      this.kv.put("ending", ending);
      this.kv.put("step", "finish" satisfies Step);
    }
    await this.destroySandbox(runId);
  }

  private async advance(): Promise<void> {
    const runId = this.kv.get<string>("runId");
    if (!runId) return;
    let step = this.kv.get<Step>("step") ?? "setup";
    if (step === "done") return;
    const run = await getRun(this.db, runId);
    const item = run && (await getItem(this.db, run.itemId));
    const project = run && (await getProject(this.db, run.projectId));
    if (!run || !item || !project) return this.missing(runId, run, item);
    if (step !== "finish" && run.status !== "running") {
      // Ended, or stopped from outside: only finishing up is left.
      if (!this.kv.get<Ending>("ending")) this.kv.put("ending", { status: run.status, outcome: run.outcome ?? "", endedAt: run.endedAt ?? this.now() });
      step = "finish";
      this.kv.put("step", step);
    }
    const ctx: StepCtx = { run, item, project, sandbox: this.sandbox(run.id) };
    if (step !== "finish") {
      try {
        await runStep(this.host(), step, ctx);
      } catch (err) {
        await this.fail(ctx, err);
      }
    }
    if (this.kv.get<Step>("step") === "finish") await this.finish(ctx);
  }

  // ---------- Endings ----------

  private async fail(ctx: StepCtx, err: unknown): Promise<void> {
    const outcome = outcomeOf(err);
    const step = this.kv.get<Step>("step");
    if (step === "finish" || step === "done") {
      // Already ended; finishing up carries on (and retries) on its own.
      console.error("run.error_after_end", { runId: ctx.run.id, outcome });
      return;
    }
    if (this.kv.get("pr")) {
      // The PR is open: the run must not be marked failed. The pr step records it on its next try
      // (the alarm's retry).
      console.error("run.error_after_pr_opened", { runId: ctx.run.id, outcome });
      throw err;
    }
    // The first write: if it fails, the alarm re-arms and the step is replayed.
    await feed(this.host(), ctx.run, "error", outcome);
    this.revokeGrants();
    await this.end(ctx, "failed", outcome);
  }

  // Records the ending and makes finishing up the next step, before touching the database: finish
  // applies it (to the run and the item) and is retried until it is done, so an ending half-written to
  // the database can't strand the run.
  private async end({ run }: StepCtx, status: "failed" | "pr_open", outcome: string): Promise<void> {
    const now = this.now();
    this.kv.put("ending", { status, outcome, endedAt: now, stageTimes: closeStage(run, now) } satisfies Ending);
    this.revokeGrants();
    await this.next("finish");
  }

  // The run, its item or its project is gone from the database: nothing left to drive. No grant stays
  // live and the sandbox goes; a run still running ends as lost (its item failed), and the project hears
  // it finished. Not retried unless these writes fail.
  private async missing(runId: string, run: Run | null, item: Item | null): Promise<void> {
    console.error("run.missing", { runId, run: !!run, item: !!item });
    this.revokeGrants();
    await this.destroySandbox(runId);
    if (run && run.status === "running") {
      await updateRun(this.db, run.id, { status: "failed", outcome: LOST, endedAt: this.now(), stageTimes: closeStage(run, this.now()) });
      if (item) await setItem(this.db, item.id, { state: "failed" });
    }
    if (run && !this.kv.get<boolean>("notified")) {
      this.kv.put("notified", true);
      await this.notifyFinished(run);
    }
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
    if (ending) {
      await updateRun(this.db, run.id, {
        status: ending.status,
        outcome: ending.outcome,
        endedAt: ending.endedAt,
        // An ending recorded without the run at hand (derived, or lost) closes the stage now.
        stageTimes: ending.stageTimes ?? closeStage(run, ending.endedAt),
        ...(ending.status === "pr_open" && pr ? { prNumber: pr.number, prUrl: pr.url, draft: item.path === "high_risk" } : {}),
      });
      if (ending.status === "failed" || ending.status === "pr_open") await setItem(this.db, item.id, { state: ending.status });
    }
    if (ending?.status === "pr_open") {
      if (pr && !this.kv.get<boolean>("prCommented")) {
        await comment(host, run, item, project, `PR opened: ${pr.url}`);
        this.kv.put("prCommented", true);
      }
      if (pr && !this.kv.get<boolean>("prFeed")) {
        await feed(host, run, "phil", `PR #${pr.number} opened`);
        this.kv.put("prFeed", true);
      }
    }
    this.revokeGrants();
    await this.destroySandbox(run.id, sandbox);
    if (!this.kv.get<boolean>("notified")) {
      this.kv.put("notified", true);
      await this.notifyFinished(run);
    }
    this.kv.put("step", "done" satisfies Step);
    await this.ctx.storage.deleteAlarm();
  }

  private async notifyFinished(run: Run): Promise<void> {
    const onFinished = this.hooks.onFinished ?? ((projectId: string) => this.env.PROJECT_AGENT.getByName(projectId).runFinished(projectId));
    try {
      await onFinished(run.projectId);
    } catch (err) {
      // The run is over either way; the project picks up its next build on its own next pass.
      console.error("run.finished_notify_failed", { runId: run.id, error: describeError(err) });
    }
  }

  // ---------- Helpers ----------

  private async destroySandbox(runId: string, sandbox: SandboxClient = this.sandbox(runId)): Promise<void> {
    try {
      await sandbox.destroy();
    } catch (err) {
      // For Phil's developers: the container outlives the run until its inactivity timeout.
      console.error("run.sandbox.destroy_failed", { runId, error: describeError(err) });
    }
  }

  /** What the sandbox may do through the outbound handler: call models (round token), push. */
  private revokeGrants(): void {
    this.kv.delete("roundToken");
    this.kv.delete("pushBranch");
    this.kv.delete("pushSha");
  }

  private async next(step: Step, delayMs = 0): Promise<void> {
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
      next: (step: Step, delayMs?: number) => this.next(step, delayMs),
      end: (ctx: StepCtx, status: "failed" | "pr_open", outcome: string) => this.end(ctx, status, outcome),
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
    };
  }

  private sandbox(runId: string): SandboxClient {
    return this.hooks.sandbox ? this.hooks.sandbox() : sandboxFor(this.env, runId);
  }

  private async run(): Promise<Run> {
    const runId = this.kv.get<string>("runId");
    if (!runId) throw new Error("run agent has no run");
    const run = await getRun(this.db, runId);
    if (!run) throw new Error(`run ${runId} not found`);
    return run;
  }
}
