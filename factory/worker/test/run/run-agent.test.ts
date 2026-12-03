import { applyD1Migrations, runDurableObjectAlarm, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { type Path, type Run, appendEvent, createProject, createRun, getItem, getRun, listRunEvents, setItem, updateRun, upsertItem } from "../../src/db/repo";
import { type SqlDb, d1Sql } from "../../src/db/sql";
import type { Note, Plan, Review } from "../../src/judge/judge";
import { AS_AGENT, BASE_GIT, ISOLATED_GIT, SWEEP_COMMAND, inOwnGroup } from "../../src/run/commands";
import type { PrClient } from "../../src/run/github-pr";
import type { RunAgent } from "../../src/run/run-agent";
import type { Ticket } from "../../src/tickets/types";
import allErrors from "../fixtures/pi/all-errors.jsonl?raw";
import okEdit from "../fixtures/pi/ok-edit.jsonl?raw";
import { FakeSandbox } from "../support/fake-sandbox";
import { FakeTicketAdapter, linearTicket } from "../support/fake-ticket-adapter";

const db = d1Sql(env.DB);
// Far enough ahead that no alarm the agent sets fires on its own; the tests step it with runDurableObjectAlarm.
const FUTURE = Date.now() + 365 * 24 * 3600_000;
const BASE = "b".repeat(40);
const TREE = "a".repeat(40);
const COMMIT = "c".repeat(40);
const PI_PGID = 4242;

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

// The fake ticket system, recording the comments Phil posts.
class CommentingAdapter extends FakeTicketAdapter {
  readonly comments: string[] = [];
  override async postComment(_externalId: string, body: string): Promise<{ id: string }> {
    this.comments.push(body);
    return { id: `c${this.comments.length}` };
  }
}

const PLAN: Plan = {
  task: "Add a gift-wrap option at checkout.",
  acceptanceCriteria: ["A gift-wrap checkbox shows at checkout", "The order records the choice"],
  installCommand: "npm ci",
  checkCommand: "npm test",
  question: null,
};
const APPROVE: Review = { verdict: "approve", feedback: "Looks good.", concerns: [], question: null };
const revise = (n: number): Review => ({ verdict: "revise", feedback: `Fix thing ${n}.`, concerns: [`Concern ${n}`], question: null });

type Opts = {
  path?: Path;
  reviews?: Review[];
  plan?: Partial<Plan>;
  logs?: Record<number, string>;
  existingBranches?: string[];
  title?: string;
};

type Fault = (sql: string, params: unknown[]) => boolean;

// Throws once for the first fault that matches, removing it.
function trip(faults: Fault[], sql: string, params: unknown[]): void {
  const i = faults.findIndex((f) => f(sql, params));
  if (i >= 0) {
    faults.splice(i, 1);
    throw new Error("injected fault");
  }
}

// The write of an `error` feed line (the first thing fail() writes).
const errorFeedLine: Fault = (sql, params) => sql.startsWith("INSERT INTO run_events") && params[3] === "error";

async function setup(opts: Opts = {}) {
  const project = await createProject(db, {
    name: "Runs",
    sourceKind: "linear",
    sourceRef: crypto.randomUUID(),
    repo: "o/r",
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: { models: { build: "test/pi-model" } },
  });
  const ticket: Ticket = linearTicket(1, { title: opts.title ?? "Gift wrap" });
  const { item } = await upsertItem(db, project.id, {
    kind: "linear",
    externalId: ticket.externalId,
    externalKey: ticket.externalKey,
    externalUrl: ticket.url,
    title: ticket.title,
  });
  await setItem(db, item.id, { state: "ready", path: opts.path ?? "quick" });
  await appendEvent(db, item.id, "checked", { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." });
  const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: null });

  const adapter = new CommentingAdapter();
  adapter.tickets = [ticket];

  // Faults injected into the agent's database calls, each thrown once.
  const dbFaults: Fault[] = [];
  // Reads that find nothing (a row deleted under the run), while a predicate matches.
  const dbHides: Fault[] = [];
  const agentDb: SqlDb = {
    ...db,
    async first(sql, params) {
      trip(dbFaults, sql, params);
      if (dbHides.some((f) => f(sql, params))) return null;
      return db.first(sql, params);
    },
    async run(sql, params) {
      trip(dbFaults, sql, params);
      return db.run(sql, params);
    },
    async batch(statements) {
      for (const s of statements) trip(dbFaults, s.sql, s.params);
      return db.batch(statements);
    },
  };
  // Simulates a crash in the middle of a step: something throws, and the failure can't be recorded
  // either (its first write fails), so the alarm is re-armed and the step replays.
  const crashOnce = (fault: Fault) => dbFaults.push(fault, errorFeedLine);

  // What the agent's storage held at chosen moments, read from inside the scripted sandbox.
  const seen = {
    tokens: [] as (string | null)[],
    scripts: [] as string[],
    prompts: [] as string[],
    pushBranch: [] as (string | null)[],
    pushSha: [] as (string | null)[],
  };
  let agentRef: RunAgent | null = null;
  const kv = () => (agentRef as unknown as { ctx: DurableObjectState }).ctx.storage.kv;
  const crash = { launch: false, push: false };

  const sandbox = new FakeSandbox();
  sandbox.files.set("/workspace/repo/package.json", '{"name":"r","scripts":{"test":"vitest"}}');
  const logs = opts.logs ?? {};
  const catAsAgent = `${AS_AGENT} cat -- `;
  sandbox
    .script("rm -rf /workspace/repo /workspace/base.git", {})
    .script(`${BASE_GIT} rev-parse HEAD`, { stdout: `${BASE}\n` })
    .script(`${ISOLATED_GIT} clone -q --no-hardlinks`, {})
    .script(`${AS_AGENT} /usr/bin/git checkout`, {})
    .script(catAsAgent, (command, _o, box) => {
      const content = box.files.get(command.slice(catAsAgent.length));
      return content === undefined ? { exitCode: 1, stderr: "No such file or directory" } : { stdout: content };
    })
    .script(`${AS_AGENT} ls -A`, { stdout: "package.json\nsrc\n" })
    .script(inOwnGroup("npm ci", 600), {})
    .script("/usr/bin/setsid /usr/bin/nohup", (command, _o, box) => {
      const round = Number(/round-(\d+)\.sh/.exec(command)?.[1]);
      seen.tokens.push(kv().get<string>("roundToken") ?? null);
      seen.scripts.push(box.files.get(`/opt/phil/round-${round}.sh`) ?? "");
      seen.prompts.push(box.files.get(`/opt/phil/prompt-${round}.txt`) ?? "");
      const log = logs[round] ?? okEdit;
      if (log !== "hang") {
        box.files.set(`/tmp/pi/round-${round}.jsonl`, log);
        box.files.set(`/tmp/pi/round-${round}.exit`, "0\n");
      }
      if (crash.launch) {
        crash.launch = false;
        throw new Error("connection lost after the launch");
      }
      return { stdout: `${PI_PGID}\n` };
    })
    .script("kill -KILL", {})
    .script(inOwnGroup("npm test", 600), { stdout: "2 passed" })
    .script("find /workspace/repo -mindepth 2", {})
    .script(`${BASE_GIT} add -A`, { stdout: `${TREE}\n` })
    .script(`${BASE_GIT} diff-tree`, { stdout: `:100644 100644 ${"1".repeat(40)} ${"2".repeat(40)} M\tsrc/a.ts\n` })
    .script(`${BASE_GIT} diff`, { stdout: "diff --git a/src/a.ts b/src/a.ts\n+x\n" })
    .script(SWEEP_COMMAND, {})
    .script("GIT_AUTHOR_NAME=phil", { stdout: `${COMMIT}\n` })
    .script(`${BASE_GIT} update-ref`, {})
    .script(`${BASE_GIT} push`, () => {
      seen.pushBranch.push(kv().get<string>("pushBranch") ?? null);
      seen.pushSha.push(kv().get<string>("pushSha") ?? null);
      if (crash.push) {
        crash.push = false;
        throw new Error("connection lost after the push");
      }
      // Again after a push that went through: git finds the branch already at the commit and sends
      // nothing ("Everything up-to-date"), exit 0.
      return {};
    })
    .script("rm -f -- /opt/phil/round-", (command, _o, box) => {
      box.files.delete(command.slice("rm -f -- ".length));
      return {};
    });

  const reviews = [...(opts.reviews ?? [APPROVE])];
  const calls = {
    plan: [] as { summary: string | null; notes: Note[]; files: string[] }[],
    review: [] as { round: number; maxRounds: number; strong: boolean; checkRan: boolean }[],
  };
  const judge = {
    async plan(_deps: unknown, _ticket: Ticket, summary: string | null, notes: Note[], files: { path: string }[]): Promise<Plan> {
      calls.plan.push({ summary, notes, files: files.map((f) => f.path) });
      return { ...PLAN, ...opts.plan };
    },
    async review(_deps: unknown, input: { round: number; maxRounds: number; strong: boolean; check: { ran: boolean } }): Promise<Review> {
      calls.review.push({ round: input.round, maxRounds: input.maxRounds, strong: input.strong, checkRan: input.check.ran });
      return reviews.shift() ?? APPROVE;
    },
  };

  const branches = new Set(opts.existingBranches ?? []);
  const prs: { repo: string; head: string; base: string; title: string; body: string; draft: boolean }[] = [];
  const githubFaults = { defaultBranch: false };
  const github: PrClient = {
    async branchExists(_repo, branch) {
      return branches.has(branch);
    },
    async openPullRequest(repo, p) {
      prs.push({ repo, ...p });
      return { number: 7, url: "https://github.com/o/r/pull/7" };
    },
    async getPullRequest() {
      return { state: "open", merged: false };
    },
    async defaultBranch() {
      if (githubFaults.defaultBranch) {
        githubFaults.defaultBranch = false;
        throw new Error("GitHub repo lookup failed: 502");
      }
      return "main";
    },
  };

  const clock = { t: FUTURE };
  const finished: string[] = [];
  const stub = env.RUN_AGENT.getByName(run.id);
  await runInDurableObject(stub, (agent: RunAgent) => {
    agentRef = agent;
    agent.hooks = {
      sandbox: () => sandbox,
      judge,
      github,
      adapter: async () => adapter,
      now: () => clock.t,
      db: agentDb,
      onFinished: async (projectId) => {
        finished.push(projectId);
      },
    };
  });
  await stub.start(run.id);

  const alarm = () => runDurableObjectAlarm(stub);
  // Steps the agent until it schedules nothing more.
  const drive = async (max = 80) => {
    for (let i = 0; i < max; i++) if (!(await alarm())) return;
    throw new Error("run did not settle");
  };
  const current = async () => (await getRun(db, run.id)) as Run;
  const feed = async () => (await listRunEvents(db, run.id)).map((e) => e.text);
  const commands = () => sandbox.execs.map((e) => e.command);
  const launches = () => sandbox.execs.filter((e) => e.command.startsWith("/usr/bin/setsid /usr/bin/nohup"));
  const storage = <T>(key: string) => runInDurableObject(stub, (_a: RunAgent, state) => state.storage.kv.get<T>(key));
  const alarmAt = () => runInDurableObject(stub, (_a: RunAgent, state) => state.storage.getAlarm());
  return {
    project,
    item,
    run,
    stub,
    sandbox,
    adapter,
    calls,
    prs,
    clock,
    finished,
    seen,
    dbFaults,
    dbHides,
    crashOnce,
    crash,
    githubFaults,
    alarm,
    drive,
    current,
    feed,
    commands,
    launches,
    storage,
    alarmAt,
  };
}

// `expected` appear in `lines` in this order (other lines may come between).
function expectInOrder(lines: string[], expected: string[]) {
  let at = 0;
  for (const line of expected) {
    const found = lines.indexOf(line, at);
    expect(found, `"${line}" after line ${at} in:\n${lines.join("\n")}`).toBeGreaterThanOrEqual(0);
    at = found + 1;
  }
}

describe("RunAgent", { timeout: 30_000 }, () => {
  test("happy path reaches pr_open", async () => {
    const t = await setup();
    expect(await t.current()).toMatchObject({ status: "running", startedAt: t.clock.t });
    expect((await getItem(db, t.item.id))?.state).toBe("building");

    await t.drive();

    expectInOrder(await t.feed(), [
      "Stage: Setup",
      "Branch phil/hha-1 created",
      "Stage: Plan",
      "Plan ready: 2 acceptance criteria",
      "Stage: Build",
      "Coding agent started (round 1)",
      "Edited src/a.ts",
      "Stage: Review",
      "Check: npm test (exit 0)",
      "Stage: PR",
      "PR #7 opened",
    ]);
    expect(t.adapter.comments).toEqual(["Started building.", "PR opened: https://github.com/o/r/pull/7"]);
    const run = await t.current();
    expect(run).toMatchObject({ status: "pr_open", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", branch: "phil/hha-1", branchPushed: true, round: 1, draft: false });
    expect(run.endedAt).not.toBeNull();
    for (const stage of ["setup", "plan", "build", "review", "pr"] as const) {
      expect(run.stageTimes[stage]?.end, stage).toBeTypeOf("number");
    }
    expect((await getItem(db, t.item.id))?.state).toBe("pr_open");
    expect(t.finished).toEqual([t.project.id]);
    // Retries start from a fresh sandbox, so this one goes.
    expect(t.sandbox.destroyed).toBe(true);

    // Every command runs without a login shell (no profile the agent could have planted is read).
    expect(t.sandbox.execs.filter((e) => e.login !== false).map((e) => e.command)).toEqual([]);

    // Setup: Phil's bare clone (root only), the cloned commit, the agent's working tree (handed over to
    // it) on the branch, the manifests and listing read as the agent.
    const cmds = t.commands();
    expect(t.sandbox.execs[0]).toMatchObject({
      command:
        "rm -rf /workspace/repo /workspace/base.git /workspace/base.index && " +
        `${ISOLATED_GIT} clone -q --bare --depth 50 https://github.com/o/r.git /workspace/base.git && chmod 700 /workspace/base.git`,
      cwd: "/workspace",
    });
    expect(cmds).toContain(`${BASE_GIT} rev-parse HEAD`);
    expect(cmds).toContain(
      `${ISOLATED_GIT} clone -q --no-hardlinks /workspace/base.git /workspace/repo && chown -R -h agent:agent /workspace/repo && ${BASE_GIT} read-tree ${BASE}`,
    );
    expect(t.sandbox.execs.find((e) => e.command.includes("checkout"))).toMatchObject({
      command: `${AS_AGENT} /usr/bin/git checkout -q -b 'phil/hha-1'`,
      cwd: "/workspace/repo",
    });
    expect(cmds).toContain(`${AS_AGENT} cat -- /workspace/repo/package.json`);
    expect(t.calls.plan).toEqual([{ summary: "Gift wrap at checkout.", notes: [], files: ["package.json", "(top-level listing)"] }]);
    // Install and the check run as the agent, under timeout, in their own process group, killed when
    // they end.
    const install = t.sandbox.execs.find((e) => e.command.includes("'npm ci'"))!;
    expect(install.timeoutS).toBe(630);
    expect(install.cwd).toBe("/workspace/repo");
    expect(install.command).toBe(
      `/usr/bin/setsid ${AS_AGENT} /usr/bin/timeout -k 10 600 /bin/bash -c 'npm ci' < /dev/null & pid=$!; wait $pid; code=$?; kill -KILL -- -$pid 2>/dev/null; exit $code`,
    );
    expect(AS_AGENT).toBe(
      "/usr/bin/setpriv --reuid=agent --regid=agent --init-groups --no-new-privs " +
        "/usr/bin/env HOME=/home/agent USER=agent LOGNAME=agent PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    );

    // The round: a fresh token in storage while Pi runs, handed over only in the uploaded script (in
    // root's /opt/phil, deleted when the round ends), Pi run as the agent.
    expect(t.launches()).toHaveLength(1);
    const [token] = t.seen.tokens;
    expect(token).toMatch(/^[0-9a-f]{32,}$/);
    expect(t.launches()[0].command).not.toContain(token as string);
    expect(t.launches()[0].command).toBe(
      `/usr/bin/setsid /usr/bin/nohup ${AS_AGENT} /bin/bash /opt/phil/round-1.sh > /dev/null 2>&1 < /dev/null & echo $!`,
    );
    expect(t.seen.scripts[0]).toContain(`OPENROUTER_API_KEY='${token}'`);
    expect(t.seen.scripts[0]).toContain("pi --mode json --provider openrouter --model 'test/pi-model'");
    expect(t.seen.scripts[0]).toContain(`-- "$(cat /opt/phil/prompt-1.txt)" > /tmp/pi/round-1.jsonl`);
    // After `--`, pi reads an argument starting with @ as a file to attach: the prompt never does.
    expect(t.seen.prompts[0]).toMatch(/^[A-Z]/);
    expect(t.seen.scripts[0]).not.toContain("--continue");
    expect(t.seen.prompts[0]).toContain("A gift-wrap checkbox shows at checkout");
    expect(cmds).toContain("rm -f -- /opt/phil/round-1.sh");
    expect(await t.storage("roundToken")).toBeUndefined();
    expect(await t.storage("launchedRound")).toBeUndefined();
    expect(await t.storage<{ jsonl: string }>("transcript:1")).toMatchObject({ jsonl: okEdit, truncated: false });
    // Pi's output is read as the agent.
    expect(cmds).toContain(`${AS_AGENT} cat -- /tmp/pi/round-1.exit`);
    expect(cmds).toContain(`${AS_AGENT} cat -- /tmp/pi/round-1.jsonl`);
    // Pi's process group is killed once its round ends, before the check.
    const piKill = cmds.indexOf(`kill -KILL -- -${PI_PGID} 2>/dev/null || true`);
    expect(piKill).toBeGreaterThan(cmds.findIndex((c) => c.startsWith("/usr/bin/setsid /usr/bin/nohup")));
    expect(piKill).toBeLessThan(cmds.indexOf(inOwnGroup("npm test", 600)));

    // The reviewed tree is recorded in Phil's repo from the agent's files, and the diff reviewed is
    // git's own text of that tree against the cloned commit.
    expect(BASE_GIT).toBe(
      "GIT_DIR=/workspace/base.git GIT_WORK_TREE=/workspace/repo GIT_INDEX_FILE=/workspace/base.index " +
        "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 /usr/bin/git -c core.hooksPath=/dev/null -c core.fsmonitor=false " +
        "-c commit.gpgSign=false -c core.attributesFile=/dev/null -c submodule.recurse=false",
    );
    // Before root reads the agent's files: every agent process killed (nothing can swap a file under
    // it), then no nested git repository (git would run its config as root).
    const check = cmds.indexOf(inOwnGroup("npm test", 600));
    const reviewSweep = cmds.indexOf(SWEEP_COMMAND, check);
    const nested = cmds.indexOf("find /workspace/repo -mindepth 2 -name .git -print -quit");
    const add = cmds.indexOf(`${BASE_GIT} add -A && ${BASE_GIT} write-tree`);
    expect(check).toBeGreaterThan(0);
    expect(reviewSweep).toBeGreaterThan(check);
    expect(nested).toBeGreaterThan(reviewSweep);
    expect(add).toBeGreaterThan(nested);
    // No submodule in the reviewed tree that the cloned commit doesn't have.
    expect(cmds).toContain(`${BASE_GIT} diff-tree -r --no-renames ${BASE} ${TREE}`);
    expect(cmds).toContain(`${BASE_GIT} diff --no-ext-diff --no-textconv --text ${BASE} ${TREE}`);
    // Root never runs git on the agent's .git: apart from Phil's repo, git runs as root only for the two
    // clones in setup (the second makes the agent's tree, before any agent code has run).
    const rootGit = cmds.filter((c) => !c.includes(AS_AGENT) && /(^|[\s;&|])(\/usr\/bin\/)?git /.test(c.replaceAll(BASE_GIT, "")));
    expect(rootGit).toEqual([
      t.sandbox.execs[0].command,
      `${ISOLATED_GIT} clone -q --no-hardlinks /workspace/base.git /workspace/repo && chown -R -h agent:agent /workspace/repo && ${BASE_GIT} read-tree ${BASE}`,
    ]);

    // The PR: every agent process killed first, the reviewed tree committed with plumbing in Phil's
    // repo, exactly that commit pushed.
    const sweep = cmds.indexOf(SWEEP_COMMAND, add);
    const commit = cmds.findIndex((c) => c.startsWith("GIT_AUTHOR_NAME=phil"));
    expect(sweep).toBeGreaterThanOrEqual(0);
    expect(sweep).toBeLessThan(commit);
    expect(SWEEP_COMMAND).toContain("pkill -KILL -u agent");
    expect(cmds[commit]).toBe(
      "GIT_AUTHOR_NAME=phil GIT_AUTHOR_EMAIL=phil@users.noreply.github.com GIT_COMMITTER_NAME=phil GIT_COMMITTER_EMAIL=phil@users.noreply.github.com " +
        `${BASE_GIT} commit-tree ${TREE} -p ${BASE} -m 'HHA-1: Gift wrap'`,
    );
    expect(cmds).toContain(`${BASE_GIT} update-ref refs/phil/reviewed ${COMMIT}`);
    const push = t.sandbox.execs.find((e) => e.command.startsWith(`${BASE_GIT} push`))!;
    expect(push.command).toBe(`${BASE_GIT} push https://github.com/o/r.git ${COMMIT}:refs/heads/phil/hha-1`);
    expect(cmds.some((c) => /git push origin|--force|\/workspace\/push/.test(c))).toBe(false);
    // The outbound handler allows the push only during it, and only of the reviewed commit.
    expect(t.seen.pushBranch).toEqual(["phil/hha-1"]);
    expect(t.seen.pushSha).toEqual([COMMIT]);
    expect(await t.storage("pushBranch")).toBeUndefined();
    expect(await t.storage("pushSha")).toBeUndefined();
    expect(t.prs).toHaveLength(1);
    expect(t.prs[0]).toMatchObject({ repo: "o/r", head: "phil/hha-1", base: "main", title: "HHA-1: Gift wrap", draft: false });
    expect(t.prs[0].body).toContain("Ticket: HHA-1 (https://linear.app/acme/issue/HHA-1)");
  });

  test("revise loops up to 2 feedback rounds on full path then opens PR with concerns", async () => {
    const t = await setup({ path: "full", reviews: [revise(1), revise(2), revise(3)] });

    await t.drive();

    expect(t.launches()).toHaveLength(3);
    expect(t.seen.scripts[1]).toContain("--continue");
    expect(t.seen.scripts[2]).toContain("--continue");
    expect(t.calls.review.map((r) => [r.round, r.maxRounds, r.strong])).toEqual([
      [1, 3, false],
      [2, 3, false],
      [3, 3, false],
    ]);
    expect(t.seen.prompts[1]).toContain("Fix thing 1.");
    expectInOrder(await t.feed(), ["Review: revise (round 1)", "Coding agent started (round 2)", "Review: revise (round 2)", "Coding agent started (round 3)", "PR #7 opened"]);
    expect((await t.current()).status).toBe("pr_open");
    expect(t.prs[0].body).toContain("⚠️ Concern 3");
    expect(t.prs[0].draft).toBe(false);
    // Each round's token was fresh.
    expect(new Set(t.seen.tokens).size).toBe(3);
  });

  test("high_risk: 3 feedback rounds, review_strong, draft PR", async () => {
    const t = await setup({ path: "high_risk", reviews: [revise(1), revise(2), revise(3), revise(4)] });

    await t.drive();

    expect(t.launches()).toHaveLength(4);
    expect(t.calls.review.map((r) => [r.round, r.maxRounds, r.strong])).toEqual([
      [1, 4, true],
      [2, 4, true],
      [3, 4, true],
      [4, 4, true],
    ]);
    expect(t.prs[0].draft).toBe(true);
    expect(await t.current()).toMatchObject({ status: "pr_open", draft: true, round: 4 });
  });

  test("Pi all-errors log fails the run with the agent error", async () => {
    const t = await setup({ logs: { 1: allErrors } });

    await t.drive();

    const run = await t.current();
    expect(run).toMatchObject({ status: "failed", outcome: "Coding agent failed: 401 Unauthorized" });
    expect(run.endedAt).not.toBeNull();
    expect(run.stageTimes.build?.end).toBeTypeOf("number");
    expect(t.prs).toHaveLength(0);
    expect((await getItem(db, t.item.id))?.state).toBe("failed");
    expect(await t.feed()).toContain("Agent error: 401 Unauthorized");
    expect(await t.storage("roundToken")).toBeUndefined();
    expect(t.sandbox.destroyed).toBe(true);
    expect(t.finished).toEqual([t.project.id]);
    expect(t.adapter.comments).toEqual(["Started building."]);
  });

  test("install fails: check skipped, PR body says check not run", async () => {
    const t = await setup();
    t.sandbox.scriptFirst(inOwnGroup("npm ci", 600), { exitCode: 1, stderr: "ERESOLVE" });

    await t.drive();

    expect(await t.feed()).toContain("Install failed (exit 1); the check will be skipped");
    expect(t.commands().some((c) => c.includes("npm test"))).toBe(false);
    expect(t.calls.review[0].checkRan).toBe(false);
    expect((await t.current()).status).toBe("pr_open");
    expect(t.prs[0].body).toContain("The check was not run: install failed (exit 1)");
  });

  test("empty diff fails with No changes made", async () => {
    const t = await setup();
    t.sandbox.scriptFirst(`${BASE_GIT} diff`, { stdout: "" });

    await t.drive();

    expect(await t.current()).toMatchObject({ status: "failed", outcome: "No changes made" });
    expect(t.calls.review).toHaveLength(0);
    expect(t.prs).toHaveLength(0);
  });

  test("a round past 900 s is killed and fails the run", async () => {
    const t = await setup({ logs: { 1: "hang" } });
    for (let i = 0; i < 20 && t.launches().length === 0; i++) await t.alarm();
    expect(await t.alarm()).toBe(true); // polled: no exit file yet
    expect((await t.current()).status).toBe("running");

    t.clock.t += 901_000;
    await t.drive();

    expect(await t.current()).toMatchObject({ status: "failed", outcome: "Coding agent timed out" });
    expect(t.commands()).toContain(`kill -KILL -- -${PI_PGID} 2>/dev/null || true`);
    expect(t.commands()).toContain("rm -f -- /opt/phil/round-1.sh");
    expect(await t.storage("roundToken")).toBeUndefined();
  });

  test("a failed clone fails the run", async () => {
    const t = await setup();
    t.sandbox.scriptFirst("rm -rf /workspace/repo /workspace/base.git", { exitCode: 128, stderr: "fatal: repository not found" });

    await t.drive();

    expect(await t.current()).toMatchObject({ status: "failed", outcome: "Clone failed (exit 128)" });
    expect(t.calls.plan).toHaveLength(0);
    expect(t.sandbox.destroyed).toBe(true);
  });

  test("a plan with a question fails until questions are supported", async () => {
    const t = await setup({ plan: { question: "Which page?" } });

    await t.drive();

    expect(await t.current()).toMatchObject({ status: "failed", outcome: "Phil needs an answer: Which page?" });
    expect(t.launches()).toHaveLength(0);
  });

  test("a branch that already exists on GitHub gets the next free suffix", async () => {
    const t = await setup({ existingBranches: ["phil/hha-1", "phil/hha-1-2"] });

    await t.drive();

    expect(t.commands()).toContain(`${BASE_GIT} push https://github.com/o/r.git ${COMMIT}:refs/heads/phil/hha-1-3`);
    expect(t.seen.pushBranch).toEqual(["phil/hha-1-3"]);
    expect(t.prs[0].head).toBe("phil/hha-1-3");
    expect((await t.current()).branch).toBe("phil/hha-1-3");
  });

  test("a project repo that isn't owner/repo by the push is refused without pushing", async () => {
    const t = await setup();
    // Changed under the run after setup checked it.
    for (let i = 0; i < 40 && (await t.storage("step")) !== "pr"; i++) await t.alarm();
    expect(await t.storage("step")).toBe("pr");
    await db.run("UPDATE projects SET repo = ? WHERE id = ?", ["o/r.git; curl evil", t.project.id]);

    await t.drive();

    expect(await t.current()).toMatchObject({ status: "failed", outcome: `The project's repo "o/r.git; curl evil" isn't owner/repo` });
    expect(t.commands().some((c) => c.includes(" push "))).toBe(false);
    expect(t.seen.pushBranch).toEqual([]);
    expect(t.prs).toHaveLength(0);
  });

  test("leftover processes that can't be stopped fail the run before the commit", async () => {
    const t = await setup();
    t.sandbox.scriptFirst(SWEEP_COMMAND, { exitCode: 1, stdout: "survivors: 77" });

    await t.drive();

    expect(await t.current()).toMatchObject({ status: "failed", outcome: "Couldn't stop the agent's processes" });
    expect(t.commands().some((c) => c.startsWith(`${BASE_GIT} add -A`))).toBe(false);
    expect(t.commands().some((c) => c.startsWith("GIT_AUTHOR_NAME=phil"))).toBe(false);
  });

  test("a nested git repository in the agent's tree fails the run before root runs git on it", async () => {
    const t = await setup();
    t.sandbox.scriptFirst("find /workspace/repo -mindepth 2", { stdout: "/workspace/repo/vendor/l\u001b[2Jib/.git\n" });

    await t.drive();

    expect(await t.current()).toMatchObject({ status: "failed", outcome: "The agent created a nested git repository at vendor/l?[2Jib/.git" });
    expect(t.commands().some((c) => c.startsWith(`${BASE_GIT} add -A`))).toBe(false);
    expect(t.calls.review).toHaveLength(0);
    expect(t.prs).toHaveLength(0);
  });

  test("a submodule the cloned commit doesn't have fails the run before the review", async () => {
    const t = await setup();
    t.sandbox.scriptFirst(`${BASE_GIT} diff-tree`, {
      stdout: `:100644 100644 ${"1".repeat(40)} ${"2".repeat(40)} M\tsrc/a.ts\n:000000 160000 ${"0".repeat(40)} ${"3".repeat(40)} A\tvendor/x\n`,
    });

    await t.drive();

    expect(await t.current()).toMatchObject({ status: "failed", outcome: "The agent added or changed a submodule at vendor/x" });
    expect(t.calls.review).toHaveLength(0);
    expect(t.prs).toHaveLength(0);
  });

  test("ticket text reaching GitHub is defused", async () => {
    const t = await setup({ title: "Fix #12 crash @team" });

    await t.drive();

    expect(t.prs[0].title).toBe("HHA-1: refs #12 crash @​team");
    expect(t.commands().find((c) => c.startsWith("GIT_AUTHOR_NAME=phil"))).toContain("-m 'HHA-1: refs #12 crash @​team'");
  });

  describe("replay after a crash mid-step", () => {
    test("setup: re-clones from scratch and posts Started building once", async () => {
      const t = await setup();
      // Crash after the comment, when the stage moves on.
      t.crashOnce((sql) => sql.startsWith("UPDATE runs SET stage"));

      await t.drive();

      expect(t.dbFaults).toEqual([]);
      expect(t.commands().filter((c) => c.includes("clone -q --bare"))).toHaveLength(2);
      expect(t.adapter.comments).toEqual(["Started building.", "PR opened: https://github.com/o/r/pull/7"]);
      expect(t.launches()).toHaveLength(1);
      expect((await t.current()).status).toBe("pr_open");
    });

    test("launch: a replay after Pi started doesn't start it again", async () => {
      const t = await setup();
      t.crash.launch = true;
      t.dbFaults.push(errorFeedLine);

      await t.drive();

      expect(t.crash.launch).toBe(false);
      expect(t.dbFaults).toEqual([]);
      expect(t.launches()).toHaveLength(1);
      expect(new Set(t.seen.tokens).size).toBe(1);
      expect(await t.current()).toMatchObject({ status: "pr_open", round: 1 });
      expect(t.prs).toHaveLength(1);
    });

    test("pr after the push: no second commit or push, one PR", async () => {
      const t = await setup();
      t.githubFaults.defaultBranch = true;
      t.dbFaults.push(errorFeedLine);

      await t.drive();

      expect(t.githubFaults.defaultBranch).toBe(false);
      expect(t.dbFaults).toEqual([]);
      expect(t.commands().filter((c) => c.startsWith(`${BASE_GIT} push`))).toHaveLength(1);
      expect(t.commands().filter((c) => c.startsWith("GIT_AUTHOR_NAME=phil"))).toHaveLength(1);
      expect(t.prs).toHaveLength(1);
      expect((await t.current()).status).toBe("pr_open");
      expect(t.adapter.comments).toHaveLength(2);
    });

    test("pr after the PR opened: never marked failed, one PR, one comment", async () => {
      const t = await setup();
      t.dbFaults.push((sql) => sql.startsWith("UPDATE runs SET pr_number"));

      await t.drive();

      expect(t.dbFaults).toEqual([]);
      expect(t.prs).toHaveLength(1);
      expect(await t.current()).toMatchObject({ status: "pr_open", prNumber: 7, outcome: "PR #7 opened" });
      expect(t.adapter.comments).toEqual(["Started building.", "PR opened: https://github.com/o/r/pull/7"]);
      expect(await t.feed()).not.toContain("Reviewed code changed before push");
      expect(t.finished).toEqual([t.project.id]);
    });

    test("after the PR comment: comment and onFinished once, run stays pr_open", async () => {
      const t = await setup();
      t.dbFaults.push((sql, params) => sql.startsWith("INSERT INTO run_events") && params.includes("PR #7 opened"));

      await t.drive();

      expect(t.dbFaults).toEqual([]);
      expect(await t.current()).toMatchObject({ status: "pr_open", outcome: "PR #7 opened", prNumber: 7 });
      expect((await getItem(db, t.item.id))?.state).toBe("pr_open");
      expect(t.adapter.comments).toEqual(["Started building.", "PR opened: https://github.com/o/r/pull/7"]);
      expect(await t.feed()).toContain("PR #7 opened");
      expect(t.finished).toEqual([t.project.id]);
      expect(t.sandbox.destroyed).toBe(true);
    });

    test("launch after the round was recorded: the same round, no second Pi", async () => {
      const t = await setup();
      t.crashOnce((sql, params) => sql.startsWith("INSERT INTO run_events") && params.includes("Coding agent started (round 1)"));

      await t.drive();

      expect(t.dbFaults).toEqual([]);
      expect(t.launches()).toHaveLength(1);
      expect(new Set(t.seen.tokens).size).toBe(1);
      expect(await t.current()).toMatchObject({ status: "pr_open", round: 1 });
      expect(t.calls.review.map((r) => r.round)).toEqual([1]);
    });

    test("an ending half-written to the database is completed by the next alarm", async () => {
      const t = await setup();
      t.dbFaults.push((sql, params) => sql.startsWith("UPDATE items") && params.includes("pr_open"));

      await t.drive();

      expect(t.dbFaults).toEqual([]);
      expect(await t.current()).toMatchObject({ status: "pr_open", outcome: "PR #7 opened", prNumber: 7 });
      expect((await getItem(db, t.item.id))?.state).toBe("pr_open");
      expect(t.finished).toEqual([t.project.id]);
      expect(t.adapter.comments).toEqual(["Started building.", "PR opened: https://github.com/o/r/pull/7"]);
      expect(await t.storage("step")).toBe("done");
    });

    test("a run stopped from outside goes straight to finishing up", async () => {
      const t = await setup();
      for (let i = 0; i < 40 && t.launches().length === 0; i++) await t.alarm();
      await updateRun(db, t.run.id, { status: "failed", outcome: "Stopped", endedAt: t.clock.t });

      await t.drive();

      expect(await t.storage("step")).toBe("done");
      expect(t.sandbox.destroyed).toBe(true);
      expect(t.finished).toEqual([t.project.id]);
      expect(await t.storage("roundToken")).toBeUndefined();
      const stopped = await t.current();
      expect(stopped).toMatchObject({ status: "failed", outcome: "Stopped" });
      expect(stopped.stageTimes.build?.end).toBeTypeOf("number");
    });

    test("a push replayed after it went through is a no-op: one PR, the same commit", async () => {
      const t = await setup();
      t.crash.push = true;
      t.dbFaults.push(errorFeedLine);

      await t.drive();

      expect(t.crash.push).toBe(false);
      expect(t.dbFaults).toEqual([]);
      const pushes = t.commands().filter((c) => c.startsWith(`${BASE_GIT} push`));
      expect(pushes).toEqual([
        `${BASE_GIT} push https://github.com/o/r.git ${COMMIT}:refs/heads/phil/hha-1`,
        `${BASE_GIT} push https://github.com/o/r.git ${COMMIT}:refs/heads/phil/hha-1`,
      ]);
      expect(t.seen.pushSha).toEqual([COMMIT, COMMIT]);
      expect(t.commands().filter((c) => c.startsWith("GIT_AUTHOR_NAME=phil"))).toHaveLength(1);
      expect(t.prs).toHaveLength(1);
      expect(await t.current()).toMatchObject({ status: "pr_open", branch: "phil/hha-1", branchPushed: true });
    });
  });

  describe("losing track of the run", () => {
    test("a project gone mid-run: grants revoked, sandbox destroyed, run and item failed, no re-arm", async () => {
      const t = await setup();
      for (let i = 0; i < 40 && t.launches().length === 0; i++) await t.alarm();
      expect(await t.storage("roundToken")).toBeDefined();
      t.dbHides.push((sql) => sql.startsWith("SELECT * FROM projects"));

      expect(await t.alarm()).toBe(true);

      expect(await t.alarmAt()).toBeNull();
      expect(await t.storage("roundToken")).toBeUndefined();
      expect(t.sandbox.destroyed).toBe(true);
      expect(await t.current()).toMatchObject({ status: "failed", outcome: "Phil lost track of this run" });
      expect((await t.current()).endedAt).not.toBeNull();
      expect((await getItem(db, t.item.id))?.state).toBe("failed");
      expect(t.finished).toEqual([t.project.id]);
      expect(await t.storage("step")).toBe("done");
    });

    test("an error that keeps happening: 20 quick retries, then the run is ended and finished hourly", async () => {
      const t = await setup();
      for (let i = 0; i < 40 && t.launches().length === 0; i++) await t.alarm();
      for (let i = 0; i < 30; i++) t.dbFaults.push((sql) => sql.startsWith("SELECT * FROM items"));

      for (let i = 0; i < 20; i++) {
        expect(await t.alarm(), `alarm ${i + 1}`).toBe(true);
        expect(await t.alarmAt()).toBe(t.clock.t + 30_000);
      }
      // The 21st failure: Phil lets go of the sandbox and records the ending, then retries hourly.
      expect(await t.alarm()).toBe(true);
      expect(await t.alarmAt()).toBe(t.clock.t + 3600_000);
      expect(await t.storage("roundToken")).toBeUndefined();
      expect(t.sandbox.destroyed).toBe(true);
      expect(await t.storage("step")).toBe("finish");
      expect((await t.current()).status).toBe("running");
      // Still failing: hourly again.
      expect(await t.alarm()).toBe(true);
      expect(await t.alarmAt()).toBe(t.clock.t + 3600_000);

      // The database is back: finishing up completes.
      t.dbFaults.length = 0;
      await t.drive();
      expect(await t.current()).toMatchObject({ status: "failed", outcome: "Phil lost track of this run" });
      expect((await getItem(db, t.item.id))?.state).toBe("failed");
      expect(t.finished).toEqual([t.project.id]);
      expect(await t.storage("step")).toBe("done");
    });

    test("losing track after the PR opened keeps the run pr_open", async () => {
      const t = await setup();
      t.dbFaults.push((sql) => sql.startsWith("UPDATE runs SET pr_number"));
      for (let i = 0; i < 60 && !(await t.storage("pr")); i++) await t.alarm();
      for (let i = 0; i < 30; i++) t.dbFaults.push((sql) => sql.startsWith("SELECT * FROM items"));
      for (let i = 0; i < 21; i++) await t.alarm();
      expect(await t.alarmAt()).toBe(t.clock.t + 3600_000);

      t.dbFaults.length = 0;
      await t.drive();

      expect(await t.current()).toMatchObject({ status: "pr_open", outcome: "PR #7 opened", prNumber: 7 });
      expect((await getItem(db, t.item.id))?.state).toBe("pr_open");
      expect(t.prs).toHaveLength(1);
      expect(t.finished).toEqual([t.project.id]);
    });
  });

  test("an alarm for a run that no longer exists stops without re-arming", async () => {
    const stub = env.RUN_AGENT.getByName("run-gone");
    await runInDurableObject(stub, async (agent: RunAgent, state) => {
      agent.hooks = { now: () => Date.now() + 365 * 24 * 3600_000 };
      state.storage.kv.put("runId", "run-gone");
      state.storage.kv.put("step", "plan");
      await state.storage.setAlarm(Date.now() + 365 * 24 * 3600_000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runInDurableObject(stub, (_a: RunAgent, state) => state.storage.getAlarm())).toBeNull();
  });

  test("an error outside a step re-arms the alarm instead of leaving the run stuck", async () => {
    const t = await setup();
    t.dbFaults.push((sql) => sql.startsWith("SELECT * FROM items"));

    expect(await t.alarm()).toBe(true);
    expect(t.dbFaults).toEqual([]);
    expect(await t.alarmAt()).toBe(t.clock.t + 30_000);
    expect((await t.current()).status).toBe("running");

    await t.drive();
    expect((await t.current()).status).toBe("pr_open");
  });
});
