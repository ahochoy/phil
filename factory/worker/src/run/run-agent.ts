// The RunAgent: one Durable Object per build run (named by the run ID). It drives one build attempt as a
// state machine stepped by its alarm, one step per alarm, so nothing holds the project's serial chain:
//
//   setup    start the sandbox, clone, create the branch, read the manifests; post "Started building."
//   plan     Phil's plan from the ticket, the readiness summary and the manifests
//   install  the plan's install command, if any (a failure only skips the check)
//   launch   round N: write the prompt and the script, grant a fresh round token, start Pi detached
//   wait     every 5 s: read round N's exit file; then revoke the token, read Pi's log into the feed
//   review   run the check, take the diff, Phil's review: revise → launch, approve or out of rounds → pr
//   pr       commit, push (the only moment pushBranch is set), open the PR, post "PR opened: <url>"
//
// Every terminal state sets the run's status, outcome and end time, closes the stage, sets the item's
// state, revokes the round token, and calls onFinished so the project can start its next build. A
// failure also destroys the sandbox. Plan questions and review "ask" end the run for now; Task 7 turns
// them into a "Needs you" pause.
//
// It also answers what the sandbox's outbound handler needs: the repo, the registries, the current round
// token and push branch, the budget left, and recording a model call Pi made.
import { DurableObject } from "cloudflare:workers";
import {
  type Item,
  type Path,
  type Project,
  type Run,
  type RunStage,
  appendEvent,
  appendRunEvent,
  getItem,
  getProject,
  getRun,
  listEvents,
  philCommentIds,
  recordModelCall,
  registryHosts,
  setItem,
  updateRun,
} from "../db/repo";
import { type SqlDb, d1Sql } from "../db/sql";
import type { Env } from "../env";
import * as judgeModule from "../judge/judge";
import { BudgetReachedError, JudgeError, type Note, type Plan, type RunJudgeDeps } from "../judge/judge";
import { describeError, modelFor } from "../model/client";
import { adapterFor } from "../project-agent";
import type { TicketAdapter } from "../tickets/types";
import { piLaunch, piPaths, piPrompt, piScript, shellQuote } from "./brief";
import { type PrCheck, type PrClient, githubPrClient, prBody } from "./github-pr";
import type { AgentCallUsage } from "./outbound";
import { parsePiLog } from "./pi-log";
import { REPO_DIR, type SandboxClient, sandboxFor } from "./sandbox";

/**
 * Test seams. Tests set these on the instance through `runInDurableObject`; production leaves them unset.
 */
export type RunHooks = {
  sandbox?: () => SandboxClient;
  judge?: { plan: typeof judgeModule.plan; review: typeof judgeModule.review };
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
  budgetLeftUsd: number;
};

type Step = "setup" | "plan" | "install" | "launch" | "wait" | "review" | "pr" | "done";

const POLL_MS = 5_000;
const ROUND_TIMEOUT_MS = 900_000;
const CLONE_TIMEOUT_S = 300;
const INSTALL_TIMEOUT_S = 600;
const CHECK_TIMEOUT_S = 600;
const PUSH_TIMEOUT_S = 300;
// Durable Object storage holds a few MB per value; a round's log is kept up to 1 MiB (its start).
const TRANSCRIPT_MAX_BYTES = 1024 * 1024;
const OUTCOME_CHARS = 500;
const STDERR_CHARS = 300;
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
// Read after the clone and handed to the plan, so it can name the install and check commands.
const MANIFESTS = ["package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod", "Gemfile", "Makefile"];
const LISTING = "(top-level listing)";
const MAX_SUFFIX = 50;

type Transcript = { jsonl: string; truncated: boolean; bytes: number };

/** Feedback rounds after the first: 2 on the quick and full paths, 3 on high-risk. */
function maxRounds(path: Path | null): number {
  return 1 + (path === "high_risk" ? 3 : 2);
}

/** `phil/<ticket key>`, lowercased, with anything git or a shell might mind turned into dashes. */
export function branchFor(externalKey: string): string {
  const slug = externalKey
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return `phil/${slug || "ticket"}`;
}

function randomToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function tail(text: string, chars: number): string {
  return text.length <= chars ? text : `…${text.slice(text.length - chars)}`;
}

function transcriptOf(jsonl: string): Transcript {
  const bytes = new TextEncoder().encode(jsonl);
  if (bytes.length <= TRANSCRIPT_MAX_BYTES) return { jsonl, truncated: false, bytes: bytes.length };
  return { jsonl: new TextDecoder().decode(bytes.slice(0, TRANSCRIPT_MAX_BYTES)), truncated: true, bytes: bytes.length };
}

/** A run that can't go on: the outcome the user sees. */
class RunFailure extends Error {
  constructor(readonly outcome: string) {
    super(outcome);
    this.name = "RunFailure";
  }
}

function outcomeOf(err: unknown): string {
  if (err instanceof RunFailure) return err.outcome;
  if (err instanceof BudgetReachedError) return "Budget reached";
  if (err instanceof JudgeError) return `Phil's ${err.step} step failed: ${err.message}`.slice(0, OUTCOME_CHARS);
  return `Run failed: ${describeError(err)}`.slice(0, OUTCOME_CHARS);
}

// What one step works with, loaded fresh at each alarm.
type StepCtx = { run: Run; item: Item; project: Project; sandbox: SandboxClient };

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
    this.kv.put("notes", [] satisfies Note[]);
    this.kv.put("step", "setup" satisfies Step);
    await this.ctx.storage.setAlarm(now);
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

  /** Advances the run by one step. A run that isn't running (stopped, finished) does nothing. */
  override async alarm(): Promise<void> {
    const runId = this.kv.get<string>("runId");
    if (!runId) return;
    const run = await getRun(this.db, runId);
    if (!run || run.status !== "running") return;
    const step = this.kv.get<Step>("step") ?? "setup";
    const item = await getItem(this.db, run.itemId);
    const project = await getProject(this.db, run.projectId);
    if (!item || !project) throw new Error(`run ${run.id} has no item or project`);
    const ctx: StepCtx = { run, item, project, sandbox: this.sandbox(run) };
    try {
      await this.step(step, ctx);
    } catch (err) {
      await this.fail(ctx, outcomeOf(err));
    }
  }

  private async step(step: Step, ctx: StepCtx): Promise<void> {
    switch (step) {
      case "setup":
        return this.setup(ctx);
      case "plan":
        return this.plan(ctx);
      case "install":
        return this.install(ctx);
      case "launch":
        return this.launch(ctx);
      case "wait":
        return this.wait(ctx);
      case "review":
        return this.review(ctx);
      case "pr":
        return this.pr(ctx);
      case "done":
        return;
    }
  }

  // ---------- Steps ----------

  private async setup({ run, item, project, sandbox }: StepCtx): Promise<void> {
    if (!REPO_PATTERN.test(project.repo)) throw new RunFailure(`The project's repo "${project.repo}" isn't owner/repo`);
    const branch = run.branch ?? branchFor(item.externalKey);
    if (run.branch === null) await updateRun(this.db, run.id, { branch });
    await sandbox.start();
    // /workspace/repo doesn't exist until the clone makes it, so the clone runs from its parent.
    const clone = await sandbox.exec(`git clone --depth 50 https://github.com/${project.repo}.git ${REPO_DIR}`, {
      cwd: "/workspace",
      timeoutS: CLONE_TIMEOUT_S,
    });
    if (clone.exitCode !== 0) {
      await this.feed(run, "error", `git clone: ${tail(clone.stderr.trim(), STDERR_CHARS)}`);
      throw new RunFailure(`Clone failed (exit ${clone.exitCode})`);
    }
    const checkout = await sandbox.exec(`git checkout -b ${shellQuote(branch)}`, { cwd: REPO_DIR });
    if (checkout.exitCode !== 0) throw new RunFailure(`Couldn't create branch ${branch} (exit ${checkout.exitCode})`);
    await this.feed(run, "phil", `Branch ${branch} created`);
    this.kv.put("repoFiles", await this.readRepoFiles(sandbox));
    await this.comment(run, item, project, "Started building.");
    await this.enterStage(run, "plan");
    await this.next("plan");
  }

  private async plan({ run, item, project }: StepCtx): Promise<void> {
    const ticket = await (await this.adapter(project)).getTicket(item.externalId);
    const plan = await this.judge().plan(
      await this.judgeDeps(run, item, project),
      ticket,
      await this.readinessSummary(item.id),
      this.notes(),
      this.kv.get<{ path: string; content: string }[]>("repoFiles") ?? [],
    );
    this.kv.put("plan", plan);
    // Task 7 pauses here as "Needs you" instead.
    if (plan.question) throw new RunFailure(`Phil needs an answer: ${plan.question}`);
    await this.feed(run, "phil", `Plan ready: ${plan.acceptanceCriteria.length} acceptance criteria`);
    await this.enterStage(run, "build");
    await this.next(plan.installCommand ? "install" : "launch");
  }

  private async install({ run, sandbox }: StepCtx): Promise<void> {
    const command = this.storedPlan().installCommand as string;
    const result = await sandbox.exec(command, { cwd: REPO_DIR, timeoutS: INSTALL_TIMEOUT_S });
    if (result.exitCode !== 0) {
      await this.feed(run, "phil", `Install failed (exit ${result.exitCode}); the check will be skipped`);
      this.kv.put("checkSkipped", `install failed (exit ${result.exitCode})`);
    } else {
      await this.feed(run, "phil", `Install: ${command} (exit 0)`);
    }
    await this.next("launch");
  }

  private async launch({ run, project, sandbox }: StepCtx): Promise<void> {
    const round = run.round + 1;
    const paths = piPaths(round);
    const notes = this.notes();
    const delivered = this.kv.get<number>("notesDelivered") ?? 0;
    const fresh = notes.slice(delivered).map((n) => (n.from === "ticket" ? `(from the ticket) ${n.text}` : n.text));
    const feedback = this.kv.get<string>("feedback") ?? null;
    await sandbox.writeFile(paths.prompt, piPrompt(this.storedPlan(), fresh, feedback));
    // A token valid only for this round: the outbound handler swaps it for the real key.
    const token = randomToken();
    this.kv.put("roundToken", token);
    await sandbox.writeFile(paths.script, piScript(round, modelFor("build", project.settings), token, round > 1));
    const started = await sandbox.exec(piLaunch(round), { cwd: REPO_DIR, timeoutS: 30 });
    if (started.exitCode !== 0) throw new RunFailure(`Coding agent didn't start (exit ${started.exitCode})`);
    await updateRun(this.db, run.id, { round });
    run.round = round;
    this.kv.put("roundStartedAt", this.now());
    this.kv.put("notesDelivered", notes.length);
    this.kv.delete("feedback");
    await this.feed(run, "phil", `Coding agent started (round ${round})`);
    await this.next("wait", POLL_MS);
  }

  private async wait({ run, sandbox }: StepCtx): Promise<void> {
    const paths = piPaths(run.round);
    const exit = await sandbox.readFile(paths.exit);
    if (exit === null || exit.trim() === "") {
      const startedAt = this.kv.get<number>("roundStartedAt") ?? this.now();
      if (this.now() - startedAt <= ROUND_TIMEOUT_MS) return this.next("wait", POLL_MS);
      await sandbox.exec("pkill -f '[p]i --mode json' || true", { cwd: "/", timeoutS: 30 });
      this.kv.delete("roundToken");
      await this.keepTranscript(run, (await sandbox.readFile(paths.events)) ?? "");
      throw new RunFailure("Coding agent timed out");
    }
    this.kv.delete("roundToken");
    const jsonl = (await sandbox.readFile(paths.events)) ?? "";
    await this.keepTranscript(run, jsonl);
    const result = parsePiLog(jsonl);
    for (const line of result.feed) await this.feed(run, "agent", line);
    if (!result.ok) throw new RunFailure(`Coding agent failed: ${result.error}`);
    await this.enterStage(run, "review");
    await this.next("review");
  }

  private async review({ run, item, project, sandbox }: StepCtx): Promise<void> {
    const plan = this.storedPlan();
    const skipped = this.kv.get<string>("checkSkipped") ?? null;
    let check = { ran: false, exitCode: null as number | null, output: "" };
    if (skipped === null && plan.checkCommand) {
      const result = await sandbox.exec(plan.checkCommand, { cwd: REPO_DIR, timeoutS: CHECK_TIMEOUT_S });
      check = { ran: true, exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}`.trim() };
      await this.feed(run, "phil", `Check: ${plan.checkCommand} (exit ${result.exitCode})`);
    }
    this.kv.put("check", {
      ran: check.ran,
      command: plan.checkCommand,
      exitCode: check.exitCode,
      skipped: check.ran ? null : (skipped ?? "no check command"),
    } satisfies PrCheck);

    const diff = await sandbox.exec("git add -N . && git diff HEAD", { cwd: REPO_DIR });
    if (diff.exitCode !== 0) throw new RunFailure(`Couldn't read the diff (exit ${diff.exitCode})`);
    if (diff.stdout.trim() === "") throw new RunFailure("No changes made");

    const rounds = maxRounds(item.path);
    const verdict = await this.judge().review(await this.judgeDeps(run, item, project), {
      plan,
      diff: diff.stdout,
      check,
      round: run.round,
      maxRounds: rounds,
      strong: item.path === "high_risk",
      notes: this.notes(),
    });
    // Task 7 pauses here as "Needs you" instead.
    if (verdict.verdict === "ask") throw new RunFailure(`Phil needs an answer: ${verdict.question ?? verdict.feedback}`);
    await this.feed(run, "phil", `Review: ${verdict.verdict} (round ${run.round})`);
    if (verdict.verdict === "revise" && run.round < rounds) {
      this.kv.put("feedback", verdict.feedback);
      await this.enterStage(run, "build");
      return this.next("launch");
    }
    // Approved, or out of rounds: what's left unresolved goes in the PR, flagged.
    const concerns = verdict.concerns.length > 0 || verdict.verdict === "approve" ? verdict.concerns : [verdict.feedback];
    this.kv.put("concerns", concerns);
    await this.enterStage(run, "pr");
    await this.next("pr");
  }

  private async pr(ctx: StepCtx): Promise<void> {
    const { run, item, project, sandbox } = ctx;
    const message = `${item.externalKey}: ${item.title}`;
    const commit = await sandbox.exec(
      `git add -A && git -c user.name=phil -c user.email=phil@users.noreply.github.com commit -q -m ${shellQuote(message)}`,
      { cwd: REPO_DIR },
    );
    if (commit.exitCode !== 0) throw new RunFailure(`Commit failed (exit ${commit.exitCode})`);

    // The outbound handler lets a push only create a branch, so a name already on GitHub gets a suffix.
    const github = this.github();
    let branch = run.branch as string;
    if (await github.branchExists(project.repo, branch)) {
      const base = branch;
      let free: string | null = null;
      for (let n = 2; n <= MAX_SUFFIX && free === null; n++) {
        if (!(await github.branchExists(project.repo, `${base}-${n}`))) free = `${base}-${n}`;
      }
      if (free === null) throw new RunFailure(`No free branch name after ${base}-${MAX_SUFFIX}`);
      const renamed = await sandbox.exec(`git branch -m ${shellQuote(free)}`, { cwd: REPO_DIR });
      if (renamed.exitCode !== 0) throw new RunFailure(`Couldn't rename the branch to ${free} (exit ${renamed.exitCode})`);
      branch = free;
      await updateRun(this.db, run.id, { branch });
      run.branch = branch;
      await this.feed(run, "phil", `Branch ${base} already exists on GitHub; using ${branch}`);
    }

    this.kv.put("pushBranch", branch);
    let push;
    try {
      push = await sandbox.exec(`git push origin ${shellQuote(branch)}`, { cwd: REPO_DIR, timeoutS: PUSH_TIMEOUT_S });
    } finally {
      this.kv.delete("pushBranch");
    }
    if (push.exitCode !== 0) {
      await this.feed(run, "error", `git push: ${tail(push.stderr.trim(), STDERR_CHARS)}`);
      throw new RunFailure(`Push failed (exit ${push.exitCode})`);
    }
    await updateRun(this.db, run.id, { branchPushed: true });

    const strong = item.path === "high_risk";
    const fresh = (await getRun(this.db, run.id)) as Run;
    const body = prBody({
      ticketKey: item.externalKey,
      ticketUrl: item.externalUrl,
      plan: this.storedPlan(),
      concerns: this.kv.get<string[]>("concerns") ?? [],
      check: this.kv.get<PrCheck>("check") ?? { ran: false, command: null, exitCode: null, skipped: "no check command" },
      rounds: run.round,
      spentUsd: fresh.spentUsd,
      strong,
    });
    const pr = await github.openPullRequest(project.repo, {
      head: branch,
      base: await github.defaultBranch(project.repo),
      title: message,
      body,
      draft: strong,
    });
    await updateRun(this.db, run.id, { prNumber: pr.number, prUrl: pr.url, draft: strong });
    await this.comment(run, item, project, `PR opened: ${pr.url}`);
    await this.end(ctx, "pr_open", `PR #${pr.number} opened`);
    await this.feed(run, "phil", `PR #${pr.number} opened`);
    await this.finished(run);
  }

  // ---------- Endings ----------

  private async fail(ctx: StepCtx, outcome: string): Promise<void> {
    // Already ended (a PR opened, then a later write threw): keep the recorded ending.
    if (this.kv.get<Step>("step") === "done") {
      console.error("run.error_after_end", { runId: ctx.run.id, outcome });
      return;
    }
    this.kv.delete("roundToken");
    this.kv.delete("pushBranch");
    await this.feed(ctx.run, "error", outcome);
    await this.end(ctx, "failed", outcome);
    try {
      await ctx.sandbox.destroy();
    } catch (err) {
      // For Phil's developers: the container outlives the run until its inactivity timeout.
      console.error("run.sandbox.destroy_failed", { runId: ctx.run.id, error: describeError(err) });
    }
    await this.finished(ctx.run);
  }

  // Records a terminal state on the run and the item, and stops stepping.
  private async end({ run, item }: StepCtx, status: "failed" | "pr_open", outcome: string): Promise<void> {
    const now = this.now();
    const stageTimes = { ...run.stageTimes };
    const current = stageTimes[run.stage];
    if (current && current.end === undefined) stageTimes[run.stage] = { ...current, end: now };
    await updateRun(this.db, run.id, { status, outcome, endedAt: now, stageTimes });
    await setItem(this.db, item.id, { state: status });
    this.kv.delete("roundToken");
    this.kv.put("step", "done" satisfies Step);
    await this.ctx.storage.deleteAlarm();
  }

  private async finished(run: Run): Promise<void> {
    const onFinished = this.hooks.onFinished ?? ((projectId: string) => this.env.PROJECT_AGENT.getByName(projectId).runFinished(projectId));
    try {
      await onFinished(run.projectId);
    } catch (err) {
      // The run is over either way; the project picks up its next build on its own next pass.
      console.error("run.finished_notify_failed", { runId: run.id, error: describeError(err) });
    }
  }

  // ---------- Helpers ----------

  private async next(step: Step, delayMs = 0): Promise<void> {
    this.kv.put("step", step);
    await this.ctx.storage.setAlarm(this.now() + delayMs);
  }

  // Closes the current stage and opens `stage`. Going back to a stage (build after a revise) keeps its
  // first start and clears its end until it closes again.
  private async enterStage(run: Run, stage: RunStage): Promise<void> {
    const now = this.now();
    const stageTimes = { ...run.stageTimes };
    const current = stageTimes[run.stage];
    if (run.stage !== stage && current && current.end === undefined) stageTimes[run.stage] = { ...current, end: now };
    const existing = stageTimes[stage];
    stageTimes[stage] = existing ? { start: existing.start } : { start: now };
    await updateRun(this.db, run.id, { stage, stageTimes });
    run.stage = stage;
    run.stageTimes = stageTimes;
  }

  private feed(run: Run, kind: "phil" | "agent" | "error", text: string): Promise<void> {
    return appendRunEvent(this.db, run, kind, text);
  }

  // A ticket comment. Failing to post doesn't stop the build; the feed says so. The comment's ID is
  // recorded so intake ignores Phil's own comment when its webhook comes back.
  private async comment(run: Run, item: Item, project: Project, body: string): Promise<void> {
    try {
      const { id } = await (await this.adapter(project)).postComment(item.externalId, body);
      await appendEvent(this.db, item.id, "comment_posted", { commentId: id });
    } catch (err) {
      await this.feed(run, "error", `Couldn't post "${body}" on the ticket: ${describeError(err).slice(0, STDERR_CHARS)}`);
    }
  }

  private async keepTranscript(run: Run, jsonl: string): Promise<void> {
    const transcript = transcriptOf(jsonl);
    this.kv.put(`transcript:${run.round}`, transcript);
    if (transcript.truncated) {
      await this.feed(run, "phil", `Round ${run.round}'s log is ${transcript.bytes} bytes; its transcript keeps the first 1 MiB`);
    }
  }

  private async readRepoFiles(sandbox: SandboxClient): Promise<{ path: string; content: string }[]> {
    const files: { path: string; content: string }[] = [];
    for (const path of MANIFESTS) {
      const content = await sandbox.readFile(`${REPO_DIR}/${path}`);
      if (content !== null) files.push({ path, content });
    }
    // package-lock.json is large; its name says npm is the installer, so that is all the plan gets.
    if ((await sandbox.readFile(`${REPO_DIR}/package-lock.json`)) !== null) files.push({ path: "package-lock.json", content: "(present)" });
    const listing = await sandbox.exec("ls -A", { cwd: REPO_DIR });
    if (listing.exitCode === 0) files.push({ path: LISTING, content: listing.stdout });
    return files;
  }

  private async readinessSummary(itemId: string): Promise<string | null> {
    const checked = (await listEvents(this.db, itemId)).filter((e) => e.kind === "checked");
    const summary = checked.at(-1)?.detail.summary;
    return typeof summary === "string" && summary.trim() !== "" ? summary : null;
  }

  private notes(): Note[] {
    return this.kv.get<Note[]>("notes") ?? [];
  }

  private storedPlan(): Plan {
    const plan = this.kv.get<Plan>("plan");
    if (!plan) throw new Error("the run has no plan");
    return plan;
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

  private judge(): NonNullable<RunHooks["judge"]> {
    return this.hooks.judge ?? { plan: judgeModule.plan, review: judgeModule.review };
  }

  private github(): PrClient {
    return this.hooks.github ?? githubPrClient(this.env);
  }

  private adapter(project: Project): Promise<TicketAdapter> {
    return this.hooks.adapter ? this.hooks.adapter() : adapterFor(this.env, project);
  }

  private sandbox(run: Run): SandboxClient {
    return this.hooks.sandbox ? this.hooks.sandbox() : sandboxFor(this.env, run.id);
  }

  private async run(): Promise<Run> {
    const runId = this.kv.get<string>("runId");
    if (!runId) throw new Error("run agent has no run");
    const run = await getRun(this.db, runId);
    if (!run) throw new Error(`run ${runId} not found`);
    return run;
  }
}
