// The steps of a build run. RunAgent (run-agent.ts) is the Durable Object shell: it loads the run, calls
// one step per alarm through a RunHost, and handles the endings. Each step does its work, then names the
// next step with host.next().
//
//   setup    start the sandbox, clone afresh, create the branch, record the cloned commit, read the
//            manifests; post "Started building." (once)
//   plan     Phil's plan from the ticket, the readiness summary and the manifests
//   install  the plan's install command, if any, in its own process group (a failure skips the check)
//   launch   round N: write the prompt and the script, grant a fresh round token, start Pi detached in
//            its own process group
//   wait     every 5 s: read round N's exit file; then revoke the token, kill Pi's group, read its log
//   review   run the check (own process group), record the tree to review (`git write-tree`), diff it
//            against the cloned commit, Phil's review: revise → launch, approve or out of rounds → pr
//   pr       stop every leftover process, commit the reviewed tree with plumbing, push it from a fresh
//            repo with git's config isolated (the only moment pushBranch is set), open the PR
//
// Alarms run at least once, so a step may run again after a crash or deploy. Each step is safe to
// replay: setup re-clones from scratch, launch and pr keep markers in storage and skip what's done.
//
// Durable Object storage keys (host.kv):
//   step, runId                       where the run is
//   notes, notesDelivered             Note[] for plan/review and Pi (Task 7 appends); how many Pi has had
//   repoFiles, baseSha, plan          setup and plan results
//   startedComment                    "Started building." was posted
//   checkSkipped, check, feedback     install failure reason; the last check; review feedback for Pi
//   roundToken, launchedRound, roundStartedAt, piPgid   the current round
//   transcript:<N>                    round N's Pi log (first 1 MiB)
//   treeSha, concerns                 the reviewed tree; concerns for the PR body
//   commitSha, pushTarget, pushed, pushBranch, pr       the pr step's progress
//   ending, prCommented, prFeed, notified               the ending's progress (run-agent.ts)
import {
  type Item,
  type Path,
  type Project,
  type Run,
  type RunStage,
  appendEvent,
  appendRunEvent,
  getRun,
  listEvents,
  updateRun,
} from "../db/repo";
import type { SqlDb } from "../db/sql";
import type * as judgeModule from "../judge/judge";
import type { Note, Plan, RunJudgeDeps } from "../judge/judge";
import { describeError, modelFor } from "../model/client";
import type { TicketAdapter } from "../tickets/types";
import { piLaunch, piPaths, piPrompt, piScript } from "./brief";
import { ISOLATED_GIT, SWEEP_COMMAND, inOwnGroup, killGroup, shellQuote } from "./commands";
import { type PrCheck, type PrClient, githubSafe, prBody } from "./github-pr";
import { parsePiLog } from "./pi-log";
import { REPO_DIR, type SandboxClient } from "./sandbox";

export type Step = "setup" | "plan" | "install" | "launch" | "wait" | "review" | "pr" | "finish" | "done";

/** What one step works with, loaded fresh at each alarm. */
export type StepCtx = { run: Run; item: Item; project: Project; sandbox: SandboxClient };

export type JudgeFns = { plan: typeof judgeModule.plan; review: typeof judgeModule.review };

/** What a step needs from the run agent. */
export type RunHost = {
  db: SqlDb;
  kv: SyncKvStorage;
  now(): number;
  judge: JudgeFns;
  github: PrClient;
  adapter(project: Project): Promise<TicketAdapter>;
  judgeDeps(run: Run, item: Item, project: Project): Promise<RunJudgeDeps>;
  /** Stores the next step and arms the alarm for it. */
  next(step: Step, delayMs?: number): Promise<void>;
  /** Records a terminal state; the agent then finishes up (comment, sandbox, the project's slot). */
  end(ctx: StepCtx, status: "failed" | "pr_open", outcome: string): Promise<void>;
};

/** A run that can't go on: the outcome the user sees. */
export class RunFailure extends Error {
  constructor(readonly outcome: string) {
    super(outcome);
    this.name = "RunFailure";
  }
}

const POLL_MS = 5_000;
const ROUND_TIMEOUT_MS = 900_000;
const CLONE_TIMEOUT_S = 300;
const INSTALL_TIMEOUT_S = 600;
const CHECK_TIMEOUT_S = 600;
const PUSH_TIMEOUT_S = 300;
const SWEEP_TIMEOUT_S = 60;
// Durable Object storage holds a few MB per value; a round's log is kept up to 1 MiB (its start).
const TRANSCRIPT_MAX_BYTES = 1024 * 1024;
const STDERR_CHARS = 300;
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
// Read after the clone and handed to the plan, so it can name the install and check commands.
const MANIFESTS = ["package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod", "Gemfile", "Makefile"];
const LISTING = "(top-level listing)";
const MAX_SUFFIX = 50;
// The pushed commit is built in a fresh repo, away from anything the sandbox's code configured.
const PUSH_DIR = "/workspace/push";
const REVIEWED_REF = "refs/phil/reviewed";
const PHIL_EMAIL = "phil@users.noreply.github.com";
const COMMIT_ENV = `GIT_AUTHOR_NAME=phil GIT_AUTHOR_EMAIL=${PHIL_EMAIL} GIT_COMMITTER_NAME=phil GIT_COMMITTER_EMAIL=${PHIL_EMAIL}`;

export const STAGE_NAMES: Record<RunStage, string> = { setup: "Setup", plan: "Plan", build: "Build", review: "Review", pr: "PR" };

type Transcript = { jsonl: string; truncated: boolean; bytes: number };

/** Runs one step. `finish` and `done` belong to the agent, not here. */
export function runStep(h: RunHost, step: Exclude<Step, "finish" | "done">, ctx: StepCtx): Promise<void> {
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
      return pr(h, ctx);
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

async function setup(h: RunHost, { run, item, project, sandbox }: StepCtx): Promise<void> {
  if (!REPO_PATTERN.test(project.repo)) throw new RunFailure(`The project's repo "${project.repo}" isn't owner/repo`);
  const branch = run.branch ?? branchFor(item.externalKey);
  if (run.branch === null) {
    await updateRun(h.db, run.id, { branch });
    run.branch = branch;
  }
  await sandbox.start();
  // /workspace/repo doesn't exist until the clone makes it, so the clone runs from its parent. A
  // replayed setup clears what an earlier attempt left.
  const clone = await sandbox.exec(`rm -rf ${REPO_DIR} && git clone --depth 50 https://github.com/${project.repo}.git ${REPO_DIR}`, {
    cwd: "/workspace",
    timeoutS: CLONE_TIMEOUT_S,
  });
  if (clone.exitCode !== 0) {
    await feed(h, run, "error", `git clone: ${tail(clone.stderr.trim(), STDERR_CHARS)}`);
    throw new RunFailure(`Clone failed (exit ${clone.exitCode})`);
  }
  const checkout = await sandbox.exec(`git checkout -b ${shellQuote(branch)}`, { cwd: REPO_DIR });
  if (checkout.exitCode !== 0) throw new RunFailure(`Couldn't create branch ${branch} (exit ${checkout.exitCode})`);
  // The commit the work starts from: reviews diff against it and the PR's commit has it as parent,
  // whatever the agent does to HEAD.
  const head = await sandbox.exec("git rev-parse HEAD", { cwd: REPO_DIR });
  const baseSha = head.stdout.trim();
  if (head.exitCode !== 0 || !SHA.test(baseSha)) throw new RunFailure("Couldn't read the cloned commit");
  h.kv.put("baseSha", baseSha);
  await feed(h, run, "phil", `Branch ${branch} created`);
  h.kv.put("repoFiles", await readRepoFiles(sandbox));
  if (!h.kv.get<boolean>("startedComment")) {
    await comment(h, run, item, project, "Started building.");
    h.kv.put("startedComment", true);
  }
  await enterStage(h, run, "plan");
  await h.next("plan");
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
  h.kv.put("plan", result);
  // Task 7 pauses here as "Needs you" instead.
  if (result.question) throw new RunFailure(`Phil needs an answer: ${result.question}`);
  await feed(h, run, "phil", `Plan ready: ${result.acceptanceCriteria.length} acceptance criteria`);
  await enterStage(h, run, "build");
  await h.next(result.installCommand ? "install" : "launch");
}

async function install(h: RunHost, { run, sandbox }: StepCtx): Promise<void> {
  const command = stored<Plan>(h, "plan").installCommand as string;
  const result = await sandbox.exec(inOwnGroup(command), { cwd: REPO_DIR, timeoutS: INSTALL_TIMEOUT_S });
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
  const round = run.round + 1;
  // Replayed after Pi was started: don't start a second Pi; its token is still the round's.
  if (h.kv.get<number>("launchedRound") !== round) {
    const paths = piPaths(round);
    const all = notes(h);
    const delivered = h.kv.get<number>("notesDelivered") ?? 0;
    const fresh = all.slice(delivered).map((n) => (n.from === "ticket" ? `(from the ticket) ${n.text}` : n.text));
    const feedback = h.kv.get<string>("feedback") ?? null;
    await sandbox.writeFile(paths.prompt, piPrompt(stored<Plan>(h, "plan"), fresh, feedback));
    // A token valid only for this round: the outbound handler swaps it for the real key.
    const token = randomToken();
    h.kv.put("roundToken", token);
    await sandbox.writeFile(paths.script, piScript(round, modelFor("build", project.settings), token, round > 1));
    h.kv.put("roundStartedAt", h.now());
    h.kv.put("notesDelivered", all.length);
    h.kv.delete("feedback");
    h.kv.delete("piPgid");
    h.kv.put("launchedRound", round);
    const started = await sandbox.exec(piLaunch(round), { cwd: REPO_DIR, timeoutS: 30 });
    if (started.exitCode !== 0) throw new RunFailure(`Coding agent didn't start (exit ${started.exitCode})`);
    const pgid = Number(started.stdout.trim());
    if (Number.isInteger(pgid) && pgid > 1) h.kv.put("piPgid", pgid);
  }
  await updateRun(h.db, run.id, { round });
  run.round = round;
  await feed(h, run, "phil", `Coding agent started (round ${round})`);
  await h.next("wait", POLL_MS);
}

async function wait(h: RunHost, { run, sandbox }: StepCtx): Promise<void> {
  const paths = piPaths(run.round);
  const exit = await sandbox.readFile(paths.exit);
  if (exit === null || exit.trim() === "") {
    const startedAt = h.kv.get<number>("roundStartedAt") ?? h.now();
    if (h.now() - startedAt <= ROUND_TIMEOUT_MS) return h.next("wait", POLL_MS);
    await sandbox.exec("pkill -f '[p]i --mode json' || true", { cwd: "/", timeoutS: 30 });
    await stopPi(h, sandbox);
    h.kv.delete("roundToken");
    await keepTranscript(h, run, (await sandbox.readFile(paths.events)) ?? "");
    throw new RunFailure("Coding agent timed out");
  }
  h.kv.delete("roundToken");
  // Whatever Pi left running in the background goes with its round.
  await stopPi(h, sandbox);
  const jsonl = (await sandbox.readFile(paths.events)) ?? "";
  await keepTranscript(h, run, jsonl);
  const result = parsePiLog(jsonl);
  for (const line of result.feed) await feed(h, run, "agent", line);
  if (!result.ok) throw new RunFailure(`Coding agent failed: ${result.error}`);
  await enterStage(h, run, "review");
  await h.next("review");
}

async function review(h: RunHost, { run, item, project, sandbox }: StepCtx): Promise<void> {
  const thePlan = stored<Plan>(h, "plan");
  const skipped = h.kv.get<string | null>("checkSkipped") ?? null;
  let check = { ran: false, exitCode: null as number | null, output: "" };
  if (skipped === null && thePlan.checkCommand) {
    const result = await sandbox.exec(inOwnGroup(thePlan.checkCommand), { cwd: REPO_DIR, timeoutS: CHECK_TIMEOUT_S });
    check = { ran: true, exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}`.trim() };
    await feed(h, run, "phil", `Check: ${thePlan.checkCommand} (exit ${result.exitCode})`);
  }
  h.kv.put("check", {
    ran: check.ran,
    command: thePlan.checkCommand,
    exitCode: check.exitCode,
    skipped: check.ran ? null : (skipped ?? "no check command"),
  } satisfies PrCheck);

  // The tree reviewed is the tree committed: the pr step commits exactly this tree.
  const written = await sandbox.exec("git add -A && git write-tree", { cwd: REPO_DIR });
  const treeSha = written.stdout.trim();
  if (written.exitCode !== 0 || !SHA.test(treeSha)) throw new RunFailure(`Couldn't record the changed files (exit ${written.exitCode})`);
  const diff = await sandbox.exec(`git diff ${stored<string>(h, "baseSha")} ${treeSha}`, { cwd: REPO_DIR });
  if (diff.exitCode !== 0) throw new RunFailure(`Couldn't read the diff (exit ${diff.exitCode})`);
  if (diff.stdout.trim() === "") throw new RunFailure("No changes made");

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
  // Task 7 pauses here as "Needs you" instead.
  if (verdict.verdict === "ask") throw new RunFailure(`Phil needs an answer: ${verdict.question ?? verdict.feedback}`);
  await feed(h, run, "phil", `Review: ${verdict.verdict} (round ${run.round})`);
  if (verdict.verdict === "revise" && run.round < rounds) {
    h.kv.put("feedback", verdict.feedback);
    await enterStage(h, run, "build");
    return h.next("launch");
  }
  // Approved, or out of rounds: what's left unresolved goes in the PR, flagged.
  const concerns = verdict.concerns.length > 0 || verdict.verdict === "approve" ? verdict.concerns : [verdict.feedback];
  h.kv.put("concerns", concerns);
  h.kv.put("treeSha", treeSha);
  await enterStage(h, run, "pr");
  await h.next("pr");
}

async function pr(h: RunHost, ctx: StepCtx): Promise<void> {
  const { run, item, project } = ctx;
  const title = githubSafe(`${item.externalKey}: ${item.title}`);
  if (!h.kv.get("pr")) {
    if (!h.kv.get<boolean>("pushed")) await commitAndPush(h, ctx, title);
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
    const opened = await h.github.openPullRequest(project.repo, {
      head: stored<string>(h, "pushTarget"),
      base: await h.github.defaultBranch(project.repo),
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

// Stops every leftover process, commits the reviewed tree with plumbing (no hooks, no signing program),
// and pushes it from a fresh repo after checking that what it fetched is that tree on the cloned commit.
async function commitAndPush(h: RunHost, ctx: StepCtx, message: string): Promise<void> {
  const { run, project, sandbox } = ctx;
  const treeSha = stored<string>(h, "treeSha");
  const baseSha = stored<string>(h, "baseSha");

  const sweep = await sandbox.exec(SWEEP_COMMAND, { cwd: "/", timeoutS: SWEEP_TIMEOUT_S });
  if (sweep.exitCode !== 0) {
    await feed(h, run, "error", `Leftover processes: ${tail(`${sweep.stdout} ${sweep.stderr}`.trim(), STDERR_CHARS)}`);
    throw new RunFailure("Couldn't stop leftover processes before the push");
  }

  let commitSha = h.kv.get<string>("commitSha");
  if (!commitSha) {
    const commit = await sandbox.exec(`${COMMIT_ENV} ${ISOLATED_GIT} commit-tree ${treeSha} -p ${baseSha} -m ${shellQuote(message)}`, {
      cwd: REPO_DIR,
    });
    const sha = commit.stdout.trim();
    if (commit.exitCode !== 0 || !SHA.test(sha)) throw new RunFailure(`Commit failed (exit ${commit.exitCode})`);
    const ref = await sandbox.exec(`${ISOLATED_GIT} update-ref ${REVIEWED_REF} ${sha}`, { cwd: REPO_DIR });
    if (ref.exitCode !== 0) throw new RunFailure(`Commit failed (exit ${ref.exitCode})`);
    h.kv.put("commitSha", sha);
    commitSha = sha;
  }

  const branch = await pushTarget(h, ctx);
  const init = await sandbox.exec(`rm -rf ${PUSH_DIR} && ${ISOLATED_GIT} init -q ${PUSH_DIR}`, { cwd: "/workspace" });
  if (init.exitCode !== 0) throw new RunFailure(`Couldn't prepare the push (exit ${init.exitCode})`);
  const fetched = await sandbox.exec(`${ISOLATED_GIT} fetch -q ${REPO_DIR} ${REVIEWED_REF}`, { cwd: PUSH_DIR });
  if (fetched.exitCode !== 0) throw new RunFailure(`Couldn't prepare the push (exit ${fetched.exitCode})`);
  const verify = await sandbox.exec(`${ISOLATED_GIT} rev-parse FETCH_HEAD 'FETCH_HEAD^{tree}' 'FETCH_HEAD^@'`, { cwd: PUSH_DIR });
  const [commit, tree, ...parents] = verify.stdout.trim().split(/\s+/);
  if (verify.exitCode !== 0 || commit !== commitSha || tree !== treeSha || parents.length !== 1 || parents[0] !== baseSha) {
    throw new RunFailure("Reviewed code changed before push");
  }

  // The outbound handler allows a push only while pushBranch is set, and only creating that branch.
  h.kv.put("pushBranch", branch);
  let push;
  try {
    push = await sandbox.exec(`${ISOLATED_GIT} push https://github.com/${project.repo}.git ${commitSha}:refs/heads/${branch}`, {
      cwd: PUSH_DIR,
      timeoutS: PUSH_TIMEOUT_S,
    });
  } finally {
    h.kv.delete("pushBranch");
  }
  if (push.exitCode !== 0) {
    await feed(h, run, "error", `git push: ${tail(push.stderr.trim(), STDERR_CHARS)}`);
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
  if (!/^[\w./-]+$/.test(branch)) throw new RunFailure(`Branch name ${branch} isn't safe to push`);
  h.kv.put("pushTarget", branch);
  return branch;
}

// ---------- Helpers ----------

async function stopPi(h: RunHost, sandbox: SandboxClient): Promise<void> {
  const pgid = h.kv.get<number>("piPgid");
  if (pgid === undefined) return;
  await sandbox.exec(killGroup(pgid), { cwd: "/", timeoutS: 30 });
  h.kv.delete("piPgid");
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

export function feed(h: Pick<RunHost, "db">, run: Pick<Run, "id" | "itemId">, kind: "phil" | "agent" | "error", text: string): Promise<void> {
  return appendRunEvent(h.db, run, kind, text);
}

/**
 * A ticket comment. Failing to post doesn't stop the build; the feed says so. The comment's ID is
 * recorded so intake ignores Phil's own comment when its webhook comes back.
 */
export async function comment(h: RunHost, run: Run, item: Item, project: Project, body: string): Promise<void> {
  try {
    const { id } = await (await h.adapter(project)).postComment(item.externalId, body);
    await appendEvent(h.db, item.id, "comment_posted", { commentId: id });
  } catch (err) {
    await feed(h, run, "error", `Couldn't post "${body}" on the ticket: ${describeError(err).slice(0, STDERR_CHARS)}`);
  }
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

async function readinessSummary(h: RunHost, itemId: string): Promise<string | null> {
  const checked = (await listEvents(h.db, itemId)).filter((e) => e.kind === "checked");
  const summary = checked.at(-1)?.detail.summary;
  return typeof summary === "string" && summary.trim() !== "" ? summary : null;
}

function notes(h: RunHost): Note[] {
  return h.kv.get<Note[]>("notes") ?? [];
}
