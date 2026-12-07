// The steps of a build run. RunAgent (run-agent.ts) is the Durable Object shell: it loads the run, calls
// one step per alarm through a RunHost, and handles the endings. Each step does its work, then names the
// next step with host.next().
//
//   setup    start the sandbox, clone afresh into Phil's bare repo (root only), record the cloned
//            commit, give the agent its working tree on the branch, read the manifests; post "Started
//            building." (once)
//   plan     Phil's plan from the ticket, the readiness summary and the manifests
//   install  the plan's install command, if any, as the agent in its own process group (a failure
//            skips the check)
//   launch   round N: (held here if the project was paused) deliver pending nudges into the notes,
//            write the prompt and the script, grant a fresh round token, start Pi detached as the agent
//            in its own process group
//   wait     every 5 s: feed Pi's new log lines; read round N's exit file; then revoke the token, kill Pi's group, read its log,
//            kill every agent process and snapshot the sandbox (the state a resumed run needs); a round
//            refused for budget pauses (and later runs again); held here if the project was paused
//   review   run the check (as the agent, own process group), kill every agent process, refuse a
//            nested git repository, record the agent's files in Phil's repo (`add -A`, `write-tree`),
//            refuse a new submodule, diff that tree against the cloned commit, Phil's review:
//            revise → launch, approve or out of rounds → pr
//   pr       kill every agent process, commit the reviewed tree with plumbing in Phil's repo, push
//            exactly that commit (the only moment pushBranch and pushSha are set), open the PR
//
// A revision run (kind `revision`, kv `revision`: the chat's instruction, or only an empty commit)
// changes an open PR on its own branch (run.branch, the PR's head ref). Each step branches on the kind:
//   setup    clones that branch (`--branch`, so baseSha is the PR's head) and checks it out (no -b); a
//            branch GitHub no longer has fails the run "The pull request's branch is gone."; for an
//            empty commit the tree to commit is baseSha's own
//   plan     skipped: revisionPlan (brief.ts) makes the task the instruction, with the install and
//            check commands of the plan the build that opened the PR kept (RunHost.priorPlan)
//   launch, wait, review   as for a build; review's diff (baseSha..tree) holding nothing ends the run
//            "No changes were needed." (pr_open, nothing pushed). An empty commit skips them: setup goes
//            straight to pr.
//   pr       `revised`: commits with parent baseSha and pushes it to the PR's branch as a fast-forward
//            (pushFrom = baseSha too: the outbound gate allows only moving the branch from it), comments
//            "Pushed <sha>: <instruction>" on the PR and ends pr_open; no PR is opened. A push GitHub
//            refuses because the branch moved fails the run "Someone pushed to the branch while I worked;
//            ask me again."
//
// A plan question or review "ask" pauses the run as "Needs you" (host.pause), as does a refused budget
// (a BudgetReachedError, handled by the agent, or Pi's 402) and a refused factory budget (a
// FactoryBudgetError, or a round with a call the Ledger refused); the run resumes at the step that paused.
// A step that finds the sandbox restarted on a fresh disk recovers first (recovery.ts).
//
// Who runs what (commands.ts): root (Phil) never runs git on the agent's .git, never reads or writes
// a file where the agent could have planted a symlink, and never uses a login shell (`login: false`).
//
// Alarms run at least once, so a step may run again after a crash or deploy. Each step is safe to
// replay: setup re-clones from scratch, launch and pr keep markers in storage and skip what's done.
//
// Durable Object storage keys (host.kv):
//   step, runId                       where the run is
//   notes, notesDelivered             Note[] for plan/review and Pi (answers, delivered nudges); how many Pi has had
//   nudges, nudgeFeed                 nudges not yet delivered; "Nudge delivered" is due
//   repoFiles, baseSha, plan          setup and plan results
//   checkSkipped, check, feedback     install failure reason; the last check; review feedback for Pi
//   roundToken, launchedRound, roundStartedAt, piPgid   the current round
//   roundModel                        the model the round's Pi was launched with (the outbound pin)
//   modelCalls                        Pi's model calls in flight and what each holds of the budget (run-agent.ts)
//   budgetRefused                     a model call of this round was refused for the budget (run-agent.ts)
//   factoryRefusal                    a model call of this round was refused by the factory's budget: the Refusal (run-agent.ts)
//   ledgerUnavailable, ledgerRelaunches  a call of this round found the Ledger unreachable (run-agent.ts); rounds run again for it in a row
//   roundBrief, relaunch              the round's notes and feedback; a round to run again (Relaunch)
//   startCount, afterSetup            the sandbox's start count when last seen; where a re-setup goes
//   snapshotRound, recovering         the round the snapshot holds; a recovery under way (recovery.ts)
//   hold                              the project is paused: hold at the next round boundary
//   transcript:<N>                    round N's Pi log (first 1 MiB)
//   piLog                             how much of the current round's log the feed has, and has seen
//   treeSha, concerns                 the reviewed tree; concerns for the PR body
//   commitSha, pushTarget, pushed, pushBranch, pushSha, pr   the pr step's progress
//   revision, pushFrom, summary, prCommented   a revision: what it does (start's input); the commit
//                                     its push moves the branch from; the agent's last words; the PR's comment went
//   pausing, pauseFed, resumeRequested  a pause's progress; started again before it was applied (run-agent.ts)
//   holdsSlot                         the run holds the project's build slot (run-agent.ts)
//   starting, startFed                a start not yet fully written; its feed line went (run-agent.ts)
//   stopKill                          stopped: finishing up kills the agent first (run-agent.ts)
//   ending, prQueued, failQueued, prFeed, revisionReported   the ending's progress (run-agent.ts)
import { FactoryBudgetUnavailableError, refusalText } from "../budget/hold";
import type { Refusal } from "../budget/ledger";
import {
  type Item,
  type Path,
  type Project,
  type Run,
  type RunStage,
  appendRunEvent,
  getItem,
  getRun,
  listEvents,
  updateRun,
} from "../db/repo";
import type { SqlDb } from "../db/sql";
import type * as judgeModule from "../judge/judge";
import type { Note, Plan, RunJudgeDeps } from "../judge/judge";
import { describeError, modelFor } from "../model/client";
import { instructionLine, revisionPushedText } from "../ticket-sync/events";
import type { TicketAdapter } from "../tickets/types";
import { type PriorPlan, piLaunch, piPaths, piPrompt, piScript, revisionPlan } from "./brief";
import {
  AS_AGENT,
  BASE_DIR,
  BASE_GIT,
  BASE_INDEX,
  FIND_NESTED_GIT,
  ISOLATED_GIT,
  REPO_DIR,
  SWEEP_COMMAND,
  inOwnGroup,
  killGroup,
  shellQuote,
} from "./commands";
import type { Revision } from "./contract";
import { type PrCheck, type PrClient, githubSafe, prBody } from "./github-pr";
import { parsePiLog, settledFeed } from "./pi-log";
import type { ExecResult, SandboxClient } from "./sandbox";

export type Step = "setup" | "plan" | "install" | "launch" | "wait" | "review" | "pr" | "pause" | "finish" | "done";

/** What one step works with, loaded fresh at each alarm. */
export type StepCtx = { run: Run; item: Item; project: Project; sandbox: SandboxClient };

export type JudgeFns = { plan: typeof judgeModule.plan; review: typeof judgeModule.review };

/** A pause: the run waits (needs_you, or held for a paused project) and later resumes at `resume`. */
export type Pause = { status: "needs_you" | "held"; kind: "ask" | "budget" | "factory_budget" | null; question: string | null; resume: Step };

/**
 * A round to run again: interrupted (budget, lost sandbox), so not round run.round + 1. Fresh when Pi's
 * session is gone (the sandbox came back without a snapshot): the whole task again, no --continue.
 */
export type Relaunch = { round: number; fresh: boolean };

type RoundBrief = { notes: Note[]; feedback: string | null };

/** What a step needs from the run agent. */
export type RunHost = {
  db: SqlDb;
  kv: SyncKvStorage;
  now(): number;
  judge: JudgeFns;
  github: PrClient;
  adapter(project: Project): Promise<TicketAdapter>;
  judgeDeps(run: Run, item: Item, project: Project): Promise<RunJudgeDeps>;
  /** For a revision: what the plan of the build that opened its PR kept, or null if there is none. */
  priorPlan(run: Run): Promise<PriorPlan | null>;
  /** Stores the next step and arms the alarm for it. */
  next(step: Step, delayMs?: number): Promise<void>;
  /** Records a terminal state; the agent then finishes up (comment, sandbox, the project's slot). */
  end(ctx: StepCtx, status: "failed" | "pr_open", outcome: string): Promise<void>;
  /** Pauses the run (not an ending): it gives up the project's slot and waits; its sandbox sleeps. */
  pause(p: Pause): Promise<void>;
  /** Ends the run stopped, leaving the item alone: it must not go on (see stillWanted). */
  abandon(outcome: string): Promise<void>;
};

/** The question a refused budget asks. */
export function budgetQuestion(budgetUsd: number): string {
  return `Budget reached ($${budgetUsd.toFixed(2)}). Raise it or stop.`;
}

/** The run has ended (stopped from outside, say) while a step was working. */
export function ended(h: Pick<RunHost, "kv">): boolean {
  const step = h.kv.get<Step>("step");
  return step === "finish" || step === "done";
}

/** A run that can't go on: the outcome the user sees. */
export class RunFailure extends Error {
  constructor(readonly outcome: string) {
    super(outcome);
    this.name = "RunFailure";
  }
}

const POLL_MS = 5_000;
// Rounds run again in a row because the Ledger couldn't be reached, before the run fails.
const MAX_LEDGER_RELAUNCHES = 20;
const ROUND_TIMEOUT_MS = 900_000;
const CLONE_TIMEOUT_S = 300;
const INSTALL_TIMEOUT_S = 600;
const CHECK_TIMEOUT_S = 600;
const PUSH_TIMEOUT_S = 300;
const SWEEP_TIMEOUT_S = 60;
// Durable Object storage holds a few MB per value; a round's log is kept up to 1 MiB (its start).
const TRANSCRIPT_MAX_BYTES = 1024 * 1024;
// One live read of Pi's log during a round (followLog).
const LIVE_READ_BYTES = 256 * 1024;
const STDERR_CHARS = 300;
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// Read after the clone and handed to the plan, so it can name the install and check commands.
const MANIFESTS = ["package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod", "Gemfile", "Makefile"];
const LISTING = "(top-level listing)";
const MAX_SUFFIX = 50;
// Room for the exec over `timeout`'s own limit and its 10 s grace.
const EXEC_SLACK_S = 30;
const WORKSPACE = "/workspace";
const REVIEWED_REF = "refs/phil/reviewed";
// A branch name that is safe on a command line and in a refspec.
const SAFE_BRANCH = /^[\w./-]+$/;
const EMPTY_COMMIT_MESSAGE = "Retrigger CI (requested in chat)";
const BRANCH_MOVED = "Someone pushed to the branch while I worked; ask me again.";
// What git says when GitHub (or git itself, from the advertised refs) refuses a push that isn't a fast-forward.
const NOT_FAST_FORWARD = /non-fast-forward|fetch first|stale info/;
const SUMMARY_CHARS = 1000;
const PHIL_EMAIL = "phil@users.noreply.github.com";
const COMMIT_ENV = `GIT_AUTHOR_NAME=phil GIT_AUTHOR_EMAIL=${PHIL_EMAIL} GIT_COMMITTER_NAME=phil GIT_COMMITTER_EMAIL=${PHIL_EMAIL}`;

export const STAGE_NAMES: Record<RunStage, string> = { setup: "Setup", plan: "Plan", build: "Build", review: "Review", pr: "PR" };

type Transcript = { jsonl: string; truncated: boolean; bytes: number };

/** Runs one step. `pause`, `finish` and `done` belong to the agent, not here. */
export function runStep(h: RunHost, step: Exclude<Step, "pause" | "finish" | "done">, ctx: StepCtx): Promise<void> {
  switch (step) {
    case "setup":
      return setup(h, ctx);
    case "plan":
      return plan(h, ctx);
    case "install":
      return install(h, ctx);
    case "launch":
      return launch(h, ctx);
    case "wait":
      return wait(h, ctx);
    case "review":
      return review(h, ctx);
    case "pr":
      return ctx.run.kind === "revision" ? revised(h, ctx) : pr(h, ctx);
  }
}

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

function stored<T>(h: RunHost, key: string): T {
  const value = h.kv.get<T>(key);
  if (value === undefined) throw new Error(`the run has no ${key}`);
  return value;
}

// ---------- Steps ----------

async function setup(h: RunHost, ctx: StepCtx): Promise<void> {
  const { run, item, project, sandbox } = ctx;
  if (!REPO_PATTERN.test(project.repo)) throw new RunFailure(`The project's repo "${project.repo}" isn't owner/repo`);
  // A revision works on its PR's own branch, which it must have been started with.
  const revision = run.kind === "revision" ? revisionOf(h, run) : null;
  const branch = run.branch ?? branchFor(item.externalKey);
  if (run.branch === null) {
    await updateRun(h.db, run.id, { branch });
    run.branch = branch;
  }
  // Set by recovery.ts when the sandbox came back without a snapshot: this setup is a fresh clone for
  // the round to run again, not the run's start.
  const after = h.kv.get<Step>("afterSetup");
  h.kv.put("startCount", (await sandbox.start()).startCount);
  // Phil's clone: a bare repo only root can read. A replayed setup clears what an earlier attempt left.
  // A revision clones its PR's branch, so the work starts from the PR's head.
  const fromBranch = revision ? ` --branch ${shellQuote(branch)}` : "";
  const clone = await sh(
    sandbox,
    `rm -rf ${REPO_DIR} ${BASE_DIR} ${BASE_INDEX} && ` +
      `${ISOLATED_GIT} clone -q --bare --depth 50${fromBranch} https://github.com/${project.repo}.git ${BASE_DIR} && chmod 700 ${BASE_DIR}`,
    { timeoutS: CLONE_TIMEOUT_S },
  );
  if (clone.exitCode !== 0) {
    await feed(h, run, "error", `git clone: ${tail(clone.stderr.trim(), STDERR_CHARS)}`);
    if (revision && /Remote branch .* not found/.test(clone.stderr)) throw new RunFailure("The pull request's branch is gone.");
    throw new RunFailure(`Clone failed (exit ${clone.exitCode})`);
  }
  // The commit the work starts from: reviews diff against it and the PR's commit has it as parent,
  // whatever the agent does to its own HEAD.
  const head = await sh(sandbox, `${BASE_GIT} rev-parse HEAD`);
  const baseSha = head.stdout.trim();
  if (head.exitCode !== 0 || !SHA.test(baseSha)) throw new RunFailure("Couldn't read the cloned commit");
  h.kv.put("baseSha", baseSha);
  // The agent's working tree: a clone of Phil's repo (made before any agent code has run, then handed
  // over), with Phil's index set to the cloned commit so files the repo tracks stay tracked.
  const tree = await sh(
    sandbox,
    `${ISOLATED_GIT} clone -q --no-hardlinks ${BASE_DIR} ${REPO_DIR} && chown -R -h agent:agent ${REPO_DIR} && ${BASE_GIT} read-tree ${baseSha}`,
    { timeoutS: CLONE_TIMEOUT_S },
  );
  if (tree.exitCode !== 0) throw new RunFailure(`Couldn't prepare the working tree (exit ${tree.exitCode})`);
  // A build creates its branch; a revision checks out the PR's (the clone's own).
  const checkout = await sh(sandbox, `${AS_AGENT} /usr/bin/git checkout -q ${revision ? "" : "-b "}${shellQuote(branch)}`, { cwd: REPO_DIR });
  if (checkout.exitCode !== 0) {
    throw new RunFailure(revision ? `Couldn't check out branch ${branch} (exit ${checkout.exitCode})` : `Couldn't create branch ${branch} (exit ${checkout.exitCode})`);
  }
  if (revision?.emptyCommit) {
    // The empty commit's tree is the PR head's own: nothing changes but the commit.
    const own = await sh(sandbox, `${BASE_GIT} rev-parse ${baseSha}^{tree}`);
    const treeSha = own.stdout.trim();
    if (own.exitCode !== 0 || !SHA.test(treeSha)) throw new RunFailure("Couldn't read the cloned commit's tree");
    h.kv.put("treeSha", treeSha);
  }
  if (after) {
    await h.next(after);
    h.kv.delete("afterSetup");
    return;
  }
  if (revision) return startRevision(h, ctx, revision);
  await feed(h, run, "phil", `Branch ${branch} created`);
  h.kv.put("repoFiles", await readRepoFiles(sandbox));
  await enterStage(h, run, "plan");
  await h.next("plan");
}

/** A revision run's revision (kv `revision`, from start); one started without it fails. */
function revisionOf(h: RunHost, run: Run): Revision {
  const revision = h.kv.get<Revision>("revision");
  if (!revision) throw new RunFailure("This revision was started without its instruction");
  if (run.branch === null || run.prNumber === null || !SAFE_BRANCH.test(run.branch) || run.branch.startsWith("-")) {
    throw new RunFailure(`The pull request's branch ${run.branch ?? "(none)"} can't be used`);
  }
  return revision;
}

/**
 * A revision after its setup, in place of the plan: an empty commit goes straight to the push; otherwise
 * the task is the instruction (revisionPlan), and the PR's goal and commands come from the plan of the
 * build that opened it, or, with none kept, the ticket's title and no commands.
 */
async function startRevision(h: RunHost, { run, item }: StepCtx, revision: Revision): Promise<void> {
  await feed(h, run, "phil", `Branch ${run.branch} checked out`);
  if (revision.emptyCommit) {
    h.kv.put("plan", revisionPlan(revision.instruction, item.title, null));
    await feed(h, run, "phil", "Empty commit to retrigger CI: no coding agent");
    await enterStage(h, run, "pr");
    return h.next("pr");
  }
  const prior = await h.priorPlan(run);
  const thePlan = revisionPlan(revision.instruction, prior?.task ?? item.title, prior);
  h.kv.put("plan", thePlan);
  await feed(h, run, "phil", `Revising PR #${run.prNumber}: the instruction is the task`);
  await enterStage(h, run, "build");
  await h.next(thePlan.installCommand ? "install" : "launch");
}

async function plan(h: RunHost, { run, item, project }: StepCtx): Promise<void> {
  const ticket = await (await h.adapter(project)).getTicket(item.externalId);
  const result = await h.judge.plan(
    await h.judgeDeps(run, item, project),
    ticket,
    await readinessSummary(h, item.id),
    notes(h),
    h.kv.get<{ path: string; content: string }[]>("repoFiles") ?? [],
  );
  // Asked here, answered in the notes: the plan runs again then.
  if (result.question) return h.pause({ status: "needs_you", kind: "ask", question: result.question, resume: "plan" });
  h.kv.put("plan", result);
  await feed(h, run, "phil", `Plan ready: ${result.acceptanceCriteria.length} acceptance criteria`);
  await enterStage(h, run, "build");
  await h.next(result.installCommand ? "install" : "launch");
}

async function install(h: RunHost, { run, sandbox }: StepCtx): Promise<void> {
  const command = stored<Plan>(h, "plan").installCommand as string;
  const result = await sh(sandbox, inOwnGroup(command, INSTALL_TIMEOUT_S), { cwd: REPO_DIR, timeoutS: INSTALL_TIMEOUT_S + EXEC_SLACK_S });
  if (result.exitCode !== 0) {
    await feed(h, run, "phil", `Install failed (exit ${result.exitCode}); the check will be skipped`);
    h.kv.put("checkSkipped", `install failed (exit ${result.exitCode})`);
  } else {
    h.kv.put("checkSkipped", null);
    await feed(h, run, "phil", `Install: ${command} (exit 0)`);
  }
  await h.next("launch");
}

async function launch(h: RunHost, { run, project, sandbox }: StepCtx): Promise<void> {
  // launchedRound is set from just before Pi starts until wait reads the round's exit file. Replayed
  // in between (whether or not the round was recorded on the run yet): the same round, no second Pi.
  const launched = h.kv.get<number>("launchedRound");
  const relaunch = h.kv.get<Relaunch>("relaunch");
  const round = launched ?? relaunch?.round ?? run.round + 1;
  if (launched === undefined) {
    // A paused project holds the run between rounds.
    if (h.kv.get<boolean>("hold")) return h.pause({ status: "held", kind: null, question: null, resume: "launch" });
    const paths = piPaths(round);
    const brief = roundBrief(h, relaunch);
    await sandbox.writeFile(paths.prompt, piPrompt(stored<Plan>(h, "plan"), brief.notes, brief.feedback, run.kind === "revision"));
    // Stopped during the write: no token is minted after the stop revoked the grants.
    if (ended(h)) return;
    // A token valid only for this round: the outbound handler swaps it for the real key.
    const token = randomToken();
    h.kv.put("roundToken", token);
    // The outbound handler pins the round's calls to this model, so a settings change mid-round doesn't
    // refuse the rest of them (the next round picks up the new setting).
    const model = modelFor("build", project.settings);
    h.kv.put("roundModel", model);
    // A round run again continues Pi's session (restored with the sandbox, or kept while it slept).
    const resume = relaunch ? !relaunch.fresh : round > 1;
    await sandbox.writeFile(paths.script, piScript(round, model, token, resume));
    // Stopped during the write: no Pi. From this check to the exec below nothing is awaited.
    if (ended(h)) {
      h.kv.delete("roundToken");
      return;
    }
    h.kv.put("roundStartedAt", h.now());
    commitBrief(h, brief);
    h.kv.delete("relaunch");
    h.kv.delete("piPgid");
    // Pi's script starts the round's log afresh (a round run again too), and a model call refused for
    // the budget (the run's or the factory's) counts only for the round it happened in.
    h.kv.delete("piLog");
    h.kv.delete("budgetRefused");
    h.kv.delete("factoryRefusal");
    h.kv.delete("ledgerUnavailable");
    h.kv.put("launchedRound", round);
    const started = await sh(sandbox, piLaunch(round), { cwd: REPO_DIR, timeoutS: 30 });
    if (started.exitCode !== 0) throw new RunFailure(`Coding agent didn't start (exit ${started.exitCode})`);
    const pgid = Number(started.stdout.trim());
    if (Number.isInteger(pgid) && pgid > 1) h.kv.put("piPgid", pgid);
  }
  if (h.kv.get<boolean>("nudgeFeed")) {
    await updateRun(h.db, run.id, { nudges: (h.kv.get<Note[]>("nudges") ?? []).map((n) => n.text) });
    await feed(h, run, "phil", "Nudge delivered");
    h.kv.delete("nudgeFeed");
  }
  await updateRun(h.db, run.id, { round });
  run.round = round;
  await feed(h, run, "phil", `Coding agent started (round ${round})`);
  await h.next("wait", POLL_MS);
}

async function wait(h: RunHost, { run, sandbox }: StepCtx): Promise<void> {
  const paths = piPaths(run.round);
  const exit = await readAsAgent(sandbox, paths.exit);
  if (exit === null || exit.trim() === "") {
    const startedAt = h.kv.get<number>("roundStartedAt") ?? h.now();
    if (h.now() - startedAt <= ROUND_TIMEOUT_MS) {
      await followLog(h, run, sandbox);
      return h.next("wait", POLL_MS);
    }
    await endRound(h, sandbox, run.round);
    const partial = (await readAsAgent(sandbox, paths.events)) ?? "";
    await keepTranscript(h, run, partial);
    await feedRest(h, run, partial);
    throw new RunFailure("Coding agent timed out");
  }
  await endRound(h, sandbox, run.round);
  const jsonl = (await readAsAgent(sandbox, paths.events)) ?? "";
  await keepTranscript(h, run, jsonl);
  const result = parsePiLog(jsonl);
  await feedRest(h, run, jsonl);
  const budget = result.ok ? null : await budgetRefused(h, run);
  // The run's own budget first (a call it refuses never reaches the Ledger); then the factory's.
  const factory = result.ok || budget !== null ? null : (h.kv.get<Refusal>("factoryRefusal") ?? null);
  // The Ledger couldn't be reached for one of the round's calls, past Pi's own retries (a deploy resets
  // it): not the agent's failure. The round runs again after the agent's step retry.
  const unavailable = !result.ok && budget === null && factory === null && h.kv.get<boolean>("ledgerUnavailable") === true;
  if (!result.ok && budget === null && factory === null && !unavailable) throw new RunFailure(`Coding agent failed: ${result.error}`);
  // A revision's chat report quotes the agent's last words (its summary of the change).
  if (result.ok && run.kind === "revision") h.kv.put("summary", result.finalText.trim().slice(0, SUMMARY_CHARS));
  // Between rounds: no agent process left, then what a resumed run needs is saved.
  await stopAgent(h, run, sandbox);
  await snapshot(h, run, sandbox);
  if (result.ok) h.kv.delete("ledgerRelaunches");
  if (unavailable) {
    // The launch that follows clears the agent's own retry count, so the rounds run again are counted here.
    const relaunches = (h.kv.get<number>("ledgerRelaunches") ?? 0) + 1;
    if (relaunches > MAX_LEDGER_RELAUNCHES) {
      h.kv.delete("ledgerRelaunches");
      throw new RunFailure("Phil couldn't check the factory budget for this build's model calls");
    }
    h.kv.put("ledgerRelaunches", relaunches);
    h.kv.put("relaunch", { round: run.round, fresh: false } satisfies Relaunch);
    h.kv.put("step", "launch" satisfies Step);
    // A passing error (not a RunFailure): the agent re-arms the alarm after RETRY_MS, with a feed line,
    // up to its cap in a row.
    throw new FactoryBudgetUnavailableError();
  }
  // The round was cut short: it runs again once the budget is raised (or the factory's has room).
  if (budget !== null) {
    h.kv.put("relaunch", { round: run.round, fresh: false } satisfies Relaunch);
    return h.pause({ status: "needs_you", kind: "budget", question: budgetQuestion(budget), resume: "launch" });
  }
  if (factory !== null) {
    h.kv.put("relaunch", { round: run.round, fresh: false } satisfies Relaunch);
    return h.pause({ status: "needs_you", kind: "factory_budget", question: refusalText(factory, "paused"), resume: "launch" });
  }
  await enterStage(h, run, "review");
  if (h.kv.get<boolean>("hold")) return h.pause({ status: "held", kind: null, question: null, resume: "review" });
  await h.next("review");
}

/** How far into round `round`'s log the feed has got (bytes), and how much of it was seen (kv piLog). */
type LogProgress = { round: number; fed: number; seen: number };

function logProgress(h: RunHost, round: number): LogProgress {
  const stored = h.kv.get<LogProgress>("piLog");
  return stored?.round === round ? stored : { round, fed: 0, seen: 0 };
}

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/**
 * While Pi works: the log past what the feed has (read as the agent, like the round's end reads it, at
 * most LIVE_READ_BYTES at a time), its settled lines into the feed, and the run marked active when the
 * log grew even with no line to show. A read that comes back full holds nothing back for an open
 * command (each read stays bounded); past TRANSCRIPT_MAX_BYTES of log the lines wait for the round's
 * end, and only the activity is kept up. The progress is stored only after the lines are written: a
 * crash between repeats a line, never loses one.
 */
async function followLog(h: RunHost, run: Run, sandbox: SandboxClient): Promise<void> {
  const progress = logProgress(h, run.round);
  const path = piPaths(run.round).events;
  const stat = await sh(sandbox, `${AS_AGENT} stat -c %s -- ${path}`, { cwd: "/" });
  const size = Number(stat.stdout.trim());
  if (stat.exitCode !== 0 || !Number.isSafeInteger(size) || size <= progress.fed) return;
  const grew = size > progress.seen;
  let fed = progress.fed;
  let lines: string[] = [];
  if (size <= TRANSCRIPT_MAX_BYTES) {
    const read = await sh(sandbox, `${AS_AGENT} tail -c +${fed + 1} -- ${path} | /usr/bin/head -c ${LIVE_READ_BYTES}`, { cwd: "/" });
    if (read.exitCode !== 0) return;
    const full = size - fed >= LIVE_READ_BYTES;
    const settled = settledFeed(read.stdout, { holdOpen: !full });
    lines = settled.feed;
    // A full read with no complete line (one huge line): skip the window rather than read it again.
    fed += settled.consumed === 0 && full ? LIVE_READ_BYTES : byteLength(read.stdout.slice(0, settled.consumed));
  }
  for (const line of lines) await feed(h, run, "agent", line);
  if (lines.length === 0 && grew) await updateRun(h.db, run.id, { lastActivityAt: Date.now() });
  h.kv.put("piLog", { round: run.round, fed, seen: Math.max(size, progress.seen) } satisfies LogProgress);
}

/** At the round's end: the feed lines of the log past what followLog already fed. */
async function feedRest(h: RunHost, run: Run, jsonl: string): Promise<void> {
  const progress = logProgress(h, run.round);
  const bytes = new TextEncoder().encode(jsonl);
  const rest = new TextDecoder().decode(bytes.subarray(Math.min(progress.fed, bytes.byteLength)));
  for (const line of parsePiLog(rest).feed) await feed(h, run, "agent", line);
  h.kv.put("piLog", { round: run.round, fed: bytes.byteLength, seen: bytes.byteLength } satisfies LogProgress);
}

/**
 * The run's budget when a failed round ran into it, else null: the spend has reached the budget, or
 * Phil refused one of the round's model calls for it (kv budgetRefused, set by the run agent: a hold
 * that would pass the budget is refused before the spend reaches it). Pi's error text isn't consulted:
 * Pi's log is the agent's to write, and its wording may not say 402.
 */
async function budgetRefused(h: RunHost, run: Run): Promise<number | null> {
  const fresh = await getRun(h.db, run.id);
  if (!fresh) return null;
  return fresh.spentUsd >= fresh.budgetUsd || h.kv.get<boolean>("budgetRefused") ? fresh.budgetUsd : null;
}

/**
 * Saves the sandbox between rounds, recording the round it holds (kv snapshotRound; recovery.ts uses
 * only a snapshot of the last finished round). A failed snapshot only weakens recovery: the older one is
 * discarded and the run goes on.
 */
async function snapshot(h: RunHost, run: Run, sandbox: SandboxClient): Promise<void> {
  h.kv.delete("snapshotRound");
  let tooLarge = false;
  try {
    const result = await sandbox.snapshot();
    if (result.saved) h.kv.put("snapshotRound", run.round);
    else tooLarge = true;
  } catch (err) {
    // For Phil's developers: a sandbox lost before the next snapshot restarts its round from a fresh clone.
    console.error("run.snapshot_failed", { runId: run.id, error: describeError(err) });
    try {
      await sandbox.discardSnapshot();
    } catch (discardErr) {
      console.error("run.snapshot_discard_failed", { runId: run.id, error: describeError(discardErr) });
    }
  }
  // Too large to keep (the sandbox dropped any older one too): recovery then starts from a fresh clone.
  if (tooLarge) await feed(h, run, "phil", "Snapshot skipped (repo too large); a lost sandbox will restart this round from a fresh clone");
}

async function review(h: RunHost, ctx: StepCtx): Promise<void> {
  const { run, item, project, sandbox } = ctx;
  const thePlan = stored<Plan>(h, "plan");
  const skipped = h.kv.get<string | null>("checkSkipped") ?? null;
  // Why the check didn't run goes to the review too: an install that failed isn't a missing command.
  let check: { ran: boolean; exitCode: number | null; output: string; skipped: string | null } = {
    ran: false,
    exitCode: null,
    output: "",
    skipped: skipped ?? "no check command",
  };
  if (skipped === null && thePlan.checkCommand) {
    const result = await sh(sandbox, inOwnGroup(thePlan.checkCommand, CHECK_TIMEOUT_S), { cwd: REPO_DIR, timeoutS: CHECK_TIMEOUT_S + EXEC_SLACK_S });
    check = { ran: true, exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}`.trim(), skipped: null };
    await feed(h, run, "phil", `Check: ${thePlan.checkCommand} (exit ${result.exitCode})`);
  }
  const prCheck: PrCheck = {
    ran: check.ran,
    command: thePlan.checkCommand,
    exitCode: check.exitCode,
    skipped: check.ran ? null : check.skipped,
    accepted: null,
  };
  h.kv.put("check", prCheck);

  // Before root reads the agent's files: no agent process left to change them under it, and no nested
  // repository for git to run inside.
  await stopAgent(h, run, sandbox);
  const nested = await sh(sandbox, FIND_NESTED_GIT, { timeoutS: CLONE_TIMEOUT_S });
  if (nested.exitCode !== 0) throw new RunFailure(`Couldn't check the changed files (exit ${nested.exitCode})`);
  const nestedAt = nested.stdout.split("\n")[0].trim();
  if (nestedAt !== "") throw new RunFailure(`The agent created a nested git repository at ${shownPath(nestedAt)}`);

  // The tree reviewed is the tree committed: the pr step commits exactly this tree, from Phil's repo,
  // which the agent can't write. The diff is git's own text: no external diff, no textconv, and
  // binary-looking files shown as text, whatever attributes the agent's files set.
  const baseSha = stored<string>(h, "baseSha");
  const written = await sh(sandbox, `${BASE_GIT} add -A && ${BASE_GIT} write-tree`, { timeoutS: CLONE_TIMEOUT_S });
  const treeSha = written.stdout.trim();
  if (written.exitCode !== 0 || !SHA.test(treeSha)) throw new RunFailure(`Couldn't record the changed files (exit ${written.exitCode})`);
  // A submodule (gitlink) the cloned commit doesn't have: nothing to review, and git would run inside it.
  const changed = await sh(sandbox, `${BASE_GIT} diff-tree -r --no-renames ${baseSha} ${treeSha}`);
  if (changed.exitCode !== 0) throw new RunFailure(`Couldn't read the diff (exit ${changed.exitCode})`);
  const gitlink = changed.stdout.split("\n").find((line) => /^:\d{6} 160000 /.test(line));
  if (gitlink) throw new RunFailure(`The agent added or changed a submodule at ${shownPath(gitlink.slice(gitlink.indexOf("\t") + 1))}`);
  const diff = await sh(sandbox, `${BASE_GIT} diff --no-ext-diff --no-textconv --text ${baseSha} ${treeSha}`);
  if (diff.exitCode !== 0) throw new RunFailure(`Couldn't read the diff (exit ${diff.exitCode})`);
  if (diff.stdout.trim() === "") {
    // A revision that changed nothing isn't a failure: the PR stays as it was.
    // (Stopped meanwhile: the stop stands.)
    if (run.kind === "revision") return ended(h) ? undefined : h.end(ctx, "pr_open", "No changes were needed.");
    throw new RunFailure("No changes made");
  }

  const rounds = maxRounds(item.path);
  const verdict = await h.judge.review(await h.judgeDeps(run, item, project), {
    plan: thePlan,
    diff: diff.stdout,
    check,
    round: run.round,
    maxRounds: rounds,
    strong: item.path === "high_risk",
    notes: notes(h),
  });
  // Asked here, answered in the notes: the check and the review run again then.
  if (verdict.verdict === "ask") return h.pause({ status: "needs_you", kind: "ask", question: verdict.question ?? verdict.feedback, resume: "review" });
  await feed(h, run, "phil", `Review: ${verdict.verdict} (round ${run.round})`);
  if (verdict.verdict === "revise" && run.round < rounds) {
    h.kv.put("feedback", verdict.feedback);
    await enterStage(h, run, "build");
    return h.next("launch");
  }
  // Approved, or out of rounds: what's left unresolved goes in the PR, flagged.
  const concerns = verdict.concerns.length > 0 || verdict.verdict === "approve" ? verdict.concerns : [verdict.feedback];
  h.kv.put("concerns", concerns);
  // A failing check the review approved anyway: its reasons go next to the check in the PR.
  if (verdict.verdict === "approve" && check.ran && check.exitCode !== 0) h.kv.put("check", { ...prCheck, accepted: verdict.feedback } satisfies PrCheck);
  h.kv.put("treeSha", treeSha);
  await enterStage(h, run, "pr");
  await h.next("pr");
}

async function pr(h: RunHost, ctx: StepCtx): Promise<void> {
  const { run, item, project } = ctx;
  const title = githubSafe(`${item.externalKey}: ${item.title}`);
  if (!h.kv.get("pr")) {
    if (!h.kv.get<boolean>("pushed")) await commitAndPush(h, ctx, title);
    // Stopped meanwhile: no PR (and no push, unless it had already gone through).
    if (ended(h)) return;
    const strong = item.path === "high_risk";
    const fresh = (await getRun(h.db, run.id)) as Run;
    const body = prBody({
      ticketKey: item.externalKey,
      ticketUrl: item.externalUrl,
      plan: stored<Plan>(h, "plan"),
      concerns: h.kv.get<string[]>("concerns") ?? [],
      check: h.kv.get<PrCheck>("check") ?? { ran: false, command: null, exitCode: null, skipped: "no check command" },
      rounds: run.round,
      spentUsd: fresh.spentUsd,
      strong,
    });
    const base = await h.github.defaultBranch(project.repo);
    if (!(await stillWanted(h, ctx))) return;
    // Stopped during the lookups: no PR. From this check to the request nothing is awaited.
    if (ended(h)) return;
    const opened = await h.github.openPullRequest(project.repo, {
      head: stored<string>(h, "pushTarget"),
      base,
      title,
      body,
      draft: strong,
    });
    // From here on the PR exists: no error may mark the run failed (the agent retries this step).
    h.kv.put("pr", opened);
  }
  const opened = stored<{ number: number; url: string }>(h, "pr");
  await updateRun(h.db, run.id, { prNumber: opened.number, prUrl: opened.url, draft: item.path === "high_risk" });
  await h.end(ctx, "pr_open", `PR #${opened.number} opened`);
}

/**
 * A revision's pr step: no new PR. The reviewed tree (or, for an empty commit, the PR head's own) is
 * committed onto the PR's head and pushed to its branch; then a comment on the PR says so, and the run
 * ends pr_open. The comment is best effort: once the commit is on the PR, nothing undoes it.
 */
async function revised(h: RunHost, ctx: StepCtx): Promise<void> {
  const { run, item, project } = ctx;
  const revision = revisionOf(h, run);
  const message = revision.emptyCommit ? EMPTY_COMMIT_MESSAGE : githubSafe(`${item.externalKey}: ${instructionLine(revision.instruction)}`.slice(0, 200));
  if (!h.kv.get<boolean>("pushed")) await commitAndPush(h, ctx, message);
  // Stopped meanwhile: no comment (and no push, unless it had already gone through).
  if (ended(h)) return;
  const sha = stored<string>(h, "commitSha");
  const prNumber = run.prNumber as number;
  if (!h.kv.get<boolean>("prCommented")) {
    try {
      await h.github.commentOnPullRequest(project.repo, prNumber, githubSafe(revisionPushedText(sha, revision.instruction)));
    } catch (err) {
      // For Phil's developers; the run's feed says so too. The ticket and the chat still hear of the push.
      console.error("run.pr_comment_failed", { runId: run.id, error: describeError(err) });
      await feed(h, run, "error", `Couldn't comment on PR #${prNumber}`);
    }
    await feed(h, run, "phil", `Pushed ${sha.slice(0, 7)} to PR #${prNumber}`);
    h.kv.put("prCommented", true);
  }
  await h.end(ctx, "pr_open", `Pushed ${sha.slice(0, 7)} to PR #${prNumber}`);
}

// Kills every agent process, commits the reviewed tree with plumbing in Phil's repo (no hooks, no
// signing program) and pushes exactly that commit: a build to a new branch (pushTarget), a revision to
// its PR's branch as a fast-forward from the cloned commit.
async function commitAndPush(h: RunHost, ctx: StepCtx, message: string): Promise<void> {
  const { run, project, sandbox } = ctx;
  const revision = run.kind === "revision";
  const treeSha = stored<string>(h, "treeSha");
  const baseSha = stored<string>(h, "baseSha");
  // The repo goes into a command line below.
  if (!REPO_PATTERN.test(project.repo)) throw new RunFailure(`The project's repo "${project.repo}" isn't owner/repo`);

  await stopAgent(h, run, sandbox);

  let commitSha = h.kv.get<string>("commitSha");
  if (!commitSha) {
    const commit = await sh(sandbox, `${COMMIT_ENV} ${BASE_GIT} commit-tree ${treeSha} -p ${baseSha} -m ${shellQuote(message)}`);
    const sha = commit.stdout.trim();
    if (commit.exitCode !== 0 || !SHA.test(sha)) throw new RunFailure(`Commit failed (exit ${commit.exitCode})`);
    const ref = await sh(sandbox, `${BASE_GIT} update-ref ${REVIEWED_REF} ${sha}`);
    if (ref.exitCode !== 0) throw new RunFailure(`Commit failed (exit ${ref.exitCode})`);
    h.kv.put("commitSha", sha);
    commitSha = sha;
  }

  // A revision's branch is the PR's (checked by revisionOf), never suffixed.
  const branch = revision ? (run.branch as string) : await pushTarget(h, ctx);
  if (!(await stillWanted(h, ctx))) return;
  // The outbound handler allows a push only while pushBranch is set, and only one creating that branch
  // at pushSha (a revision: only one moving it from pushFrom to pushSha). A stop revokes them all; once
  // stopped, they're never set again. Nothing is awaited between these writes.
  if (ended(h)) return;
  if (revision) h.kv.put("pushFrom", baseSha);
  h.kv.put("pushBranch", branch);
  h.kv.put("pushSha", commitSha);
  let push: ExecResult;
  try {
    push = await sh(sandbox, `${BASE_GIT} push https://github.com/${project.repo}.git ${commitSha}:refs/heads/${branch}`, {
      timeoutS: PUSH_TIMEOUT_S,
    });
  } finally {
    h.kv.delete("pushBranch");
    h.kv.delete("pushSha");
    h.kv.delete("pushFrom");
  }
  if (push.exitCode !== 0) {
    if (ended(h)) return; // refused because the run was stopped mid-push
    await feed(h, run, "error", `git push: ${tail(push.stderr.trim(), STDERR_CHARS)}`);
    // The PR's branch moved since the clone: not overwritten, and the user can ask again.
    if (revision && NOT_FAST_FORWARD.test(push.stderr)) throw new RunFailure(BRANCH_MOVED);
    throw new RunFailure(`Push failed (exit ${push.exitCode})`);
  }
  h.kv.put("pushed", true);
  await updateRun(h.db, run.id, { branchPushed: true });
}

// The branch to push to, chosen once: the run's branch, or its next free suffix when GitHub already has
// it (a push may only create a branch).
async function pushTarget(h: RunHost, { run, project }: StepCtx): Promise<string> {
  const chosen = h.kv.get<string>("pushTarget");
  if (chosen) return chosen;
  const base = run.branch as string;
  let branch = base;
  if (await h.github.branchExists(project.repo, base)) {
    let free: string | null = null;
    for (let n = 2; n <= MAX_SUFFIX && free === null; n++) {
      if (!(await h.github.branchExists(project.repo, `${base}-${n}`))) free = `${base}-${n}`;
    }
    if (free === null) throw new RunFailure(`No free branch name after ${base}-${MAX_SUFFIX}`);
    branch = free;
    await updateRun(h.db, run.id, { branch });
    run.branch = branch;
    await feed(h, run, "phil", `Branch ${base} already exists on GitHub; using ${branch}`);
  }
  if (!SAFE_BRANCH.test(branch)) throw new RunFailure(`Branch name ${branch} isn't safe to push`);
  h.kv.put("pushTarget", branch);
  return branch;
}

// ---------- Helpers ----------

/** Kills every agent process (SWEEP_COMMAND); fails the run if any survive. */
async function stopAgent(h: RunHost, run: Run, sandbox: SandboxClient): Promise<void> {
  const sweep = await sh(sandbox, SWEEP_COMMAND, { cwd: "/", timeoutS: SWEEP_TIMEOUT_S });
  if (sweep.exitCode !== 0) {
    await feed(h, run, "error", `Leftover processes: ${tail(`${sweep.stdout} ${sweep.stderr}`.trim(), STDERR_CHARS)}`);
    throw new RunFailure("Couldn't stop the agent's processes");
  }
}

/**
 * Read fresh before the push and before the PR: whether the run may still go on. Its stop can be lost
 * (the project couldn't reach the agent), so the database is the backstop: a run the project stopped
 * there, or whose item was dropped (ticket closed or unlabelled) or is no longer building, is abandoned.
 */
async function stillWanted(h: RunHost, { run, item }: StepCtx): Promise<boolean> {
  const fresh = await getRun(h.db, run.id);
  if (fresh && (fresh.status === "stopped" || fresh.status === "failed")) {
    await h.abandon(fresh.outcome ?? "Stopped");
    return false;
  }
  const current = await getItem(h.db, item.id);
  if (current?.state === "building") return true;
  await h.abandon(current?.state === "dropped" ? "Ticket closed or its phil label removed" : "The item is no longer being built");
  return false;
}

/** A path from the agent's tree for an outcome: relative to it, printable ASCII only, capped. */
function shownPath(path: string): string {
  const relative = path.startsWith(`${REPO_DIR}/`) ? path.slice(REPO_DIR.length + 1) : path;
  const printable = relative.replace(/[^\x20-\x7e]/g, "?");
  return printable.length <= 200 ? printable : `${printable.slice(0, 200)}…`;
}

/** Root's commands: no login shell, a fixed PATH (SandboxClient's `login: false`), from /workspace. */
function sh(sandbox: SandboxClient, command: string, opts: { cwd?: string; timeoutS?: number } = {}): Promise<ExecResult> {
  return sandbox.exec(command, { cwd: WORKSPACE, ...opts, login: false });
}

/**
 * A file in a place the agent can write, read as the agent (so a symlink it planted reads only what
 * it could read anyway); null when it can't be read.
 */
async function readAsAgent(sandbox: SandboxClient, path: string): Promise<string | null> {
  const result = await sh(sandbox, `${AS_AGENT} cat -- ${path}`, { cwd: "/" });
  return result.exitCode === 0 ? result.stdout : null;
}

/**
 * Ends Pi's round: revokes its token, kills its process group (whatever it left running in the
 * background goes with it), deletes the script holding the token, and clears launchedRound.
 */
async function endRound(h: RunHost, sandbox: SandboxClient, round: number): Promise<void> {
  // Model calls still held (kv modelCalls) are left to settle or expire: one may still be streaming.
  h.kv.delete("roundToken");
  const pgid = h.kv.get<number>("piPgid");
  if (pgid !== undefined) {
    await sh(sandbox, killGroup(pgid), { cwd: "/", timeoutS: 30 });
    h.kv.delete("piPgid");
  }
  await sh(sandbox, `rm -f -- ${piPaths(round).script}`, { cwd: "/" });
  h.kv.delete("launchedRound");
}

/**
 * Closes the current stage and opens `stage`, with a feed line. Going back to a stage (build after a
 * revise) keeps its first start and clears its end until it closes again.
 */
export async function enterStage(h: RunHost, run: Run, stage: RunStage): Promise<void> {
  const now = h.now();
  const stageTimes = { ...run.stageTimes };
  const current = stageTimes[run.stage];
  if (run.stage !== stage && current && current.end === undefined) stageTimes[run.stage] = { ...current, end: now };
  const existing = stageTimes[stage];
  stageTimes[stage] = existing ? { start: existing.start } : { start: now };
  await updateRun(h.db, run.id, { stage, stageTimes });
  run.stage = stage;
  run.stageTimes = stageTimes;
  await feed(h, run, "phil", `Stage: ${STAGE_NAMES[stage]}`);
}

export function feed(
  h: Pick<RunHost, "db">,
  run: Pick<Run, "id" | "itemId">,
  kind: "phil" | "agent" | "error" | "user" | "ticket",
  text: string,
): Promise<void> {
  return appendRunEvent(h.db, run, kind, text);
}

async function keepTranscript(h: RunHost, run: Run, jsonl: string): Promise<void> {
  const transcript = transcriptOf(jsonl);
  h.kv.put(`transcript:${run.round}`, transcript);
  if (transcript.truncated) {
    await feed(h, run, "phil", `Round ${run.round}'s log is ${transcript.bytes} bytes; its transcript keeps the first 1 MiB`);
  }
}

async function readRepoFiles(sandbox: SandboxClient): Promise<{ path: string; content: string }[]> {
  const files: { path: string; content: string }[] = [];
  // Read as the agent: the repo's files may be symlinks to anywhere.
  for (const path of MANIFESTS) {
    const content = await readAsAgent(sandbox, `${REPO_DIR}/${path}`);
    if (content !== null) files.push({ path, content });
  }
  // package-lock.json is large; its name says npm is the installer, so that is all the plan gets.
  const lock = await sh(sandbox, `${AS_AGENT} test -f ${REPO_DIR}/package-lock.json`, { cwd: REPO_DIR });
  if (lock.exitCode === 0) files.push({ path: "package-lock.json", content: "(present)" });
  const listing = await sh(sandbox, `${AS_AGENT} ls -A`, { cwd: REPO_DIR });
  if (listing.exitCode === 0) files.push({ path: LISTING, content: listing.stdout });
  return files;
}

async function readinessSummary(h: RunHost, itemId: string): Promise<string | null> {
  const checked = (await listEvents(h.db, itemId)).filter((e) => e.kind === "checked");
  const summary = checked.at(-1)?.detail.summary;
  return typeof summary === "string" && summary.trim() !== "" ? summary : null;
}

function notes(h: RunHost): Note[] {
  return h.kv.get<Note[]>("notes") ?? [];
}

/**
 * What a round's prompt carries besides the plan: notes Pi hasn't had (pending nudges join the notes
 * here, so plan and review see them from now on) and review feedback. A round run again carries what it
 * carried the first time, plus anything new; a fresh one (Pi's session lost) carries every note.
 * Recorded as delivered by commitBrief, once the round is launched.
 */
function roundBrief(h: RunHost, relaunch: Relaunch | undefined): RoundBrief {
  const pending = h.kv.get<Note[]>("nudges") ?? [];
  if (pending.length > 0) {
    h.kv.put("notes", [...notes(h), ...pending]);
    h.kv.delete("nudges");
    h.kv.put("nudgeFeed", true);
  }
  const all = notes(h);
  // Who said what stays with each note: piPrompt keeps the ticket's apart, as untrusted data.
  const unseen = all.slice(h.kv.get<number>("notesDelivered") ?? 0);
  let brief: RoundBrief;
  if (relaunch?.fresh) brief = { notes: all, feedback: null };
  else if (relaunch) {
    const before = h.kv.get<RoundBrief>("roundBrief") ?? { notes: [], feedback: null };
    brief = { notes: [...before.notes, ...unseen], feedback: before.feedback };
  } else brief = { notes: unseen, feedback: h.kv.get<string>("feedback") ?? null };
  return brief;
}

function commitBrief(h: RunHost, brief: RoundBrief): void {
  h.kv.put("roundBrief", brief);
  h.kv.put("notesDelivered", notes(h).length);
  h.kv.delete("feedback");
}
