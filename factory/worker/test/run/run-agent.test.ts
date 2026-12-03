import { applyD1Migrations, runDurableObjectAlarm, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { type Path, type Run, appendEvent, createProject, createRun, getItem, getRun, listRunEvents, setItem, upsertItem } from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";
import type { Note, Plan, Review } from "../../src/judge/judge";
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
  // A feed line whose write throws.
  failFeed?: string;
};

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
  const ticket: Ticket = linearTicket(1, { title: "Gift wrap" });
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

  // What the agent's storage held at chosen moments, read from inside the scripted sandbox.
  const seen = { tokens: [] as (string | null)[], scripts: [] as string[], pushBranch: [] as (string | null)[] };
  let agentRef: RunAgent | null = null;
  const kv = () => (agentRef as unknown as { ctx: DurableObjectState }).ctx.storage.kv;

  const sandbox = new FakeSandbox();
  sandbox.files.set("/workspace/repo/package.json", '{"name":"r","scripts":{"test":"vitest"}}');
  const logs = opts.logs ?? {};
  sandbox
    .script("git clone", {})
    .script("git checkout -b", {})
    .script("ls -A", { stdout: "package.json\nsrc\n" })
    .script("npm ci", {})
    .script("setsid nohup", (command, _o, box) => {
      const round = Number(/round-(\d+)\.sh/.exec(command)?.[1]);
      seen.tokens.push(kv().get<string>("roundToken") ?? null);
      seen.scripts.push(box.files.get(`/tmp/pi/round-${round}.sh`) ?? "");
      const log = logs[round] ?? okEdit;
      if (log !== "hang") {
        box.files.set(`/tmp/pi/round-${round}.jsonl`, log);
        box.files.set(`/tmp/pi/round-${round}.exit`, "0\n");
      }
      return {};
    })
    .script("npm test", { stdout: "2 passed" })
    .script("git add -N . && git diff HEAD", { stdout: "diff --git a/src/a.ts b/src/a.ts\n+x\n" })
    .script("git add -A", {})
    .script("git branch -m", {})
    .script("git push origin", () => {
      seen.pushBranch.push(kv().get<string>("pushBranch") ?? null);
      return {};
    })
    .script("pkill", {});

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
      db: {
        ...db,
        async batch(statements) {
          if (opts.failFeed && statements.some((s) => s.params.includes(opts.failFeed))) throw new Error("D1 unavailable");
          return db.batch(statements);
        },
      },
      onFinished: async (projectId) => {
        finished.push(projectId);
      },
    };
  });
  await stub.start(run.id);

  const alarm = () => runDurableObjectAlarm(stub);
  // Steps the agent until it schedules nothing more.
  const drive = async (max = 60) => {
    for (let i = 0; i < max; i++) if (!(await alarm())) return;
    throw new Error("run did not settle");
  };
  const current = async () => (await getRun(db, run.id)) as Run;
  const feed = async () => (await listRunEvents(db, run.id)).map((e) => e.text);
  const launches = () => sandbox.execs.filter((e) => e.command.startsWith("setsid nohup"));
  const storage = <T>(key: string) => runInDurableObject(stub, (_a: RunAgent, state) => state.storage.kv.get<T>(key));
  return { project, item, run, stub, sandbox, adapter, calls, prs, clock, finished, seen, alarm, drive, current, feed, launches, storage };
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
      "Branch phil/hha-1 created",
      "Plan ready: 2 acceptance criteria",
      "Coding agent started (round 1)",
      "Edited src/a.ts",
      "Check: npm test (exit 0)",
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

    // Setup: clone from /workspace, the branch, the manifests and listing for the plan, then install.
    const clone = t.sandbox.execs.find((e) => e.command.startsWith("git clone"))!;
    expect(clone.command).toContain("https://github.com/o/r.git");
    expect(clone.command).toContain("--depth 50");
    expect(clone.cwd).toBe("/workspace");
    expect(t.calls.plan).toEqual([{ summary: "Gift wrap at checkout.", notes: [], files: ["package.json", "(top-level listing)"] }]);
    expect(t.sandbox.execs.find((e) => e.command === "npm ci")?.timeoutS).toBe(600);

    // The round: a fresh token in storage while Pi runs, handed over only in the uploaded script.
    expect(t.launches()).toHaveLength(1);
    const [token] = t.seen.tokens;
    expect(token).toMatch(/^[0-9a-f]{32,}$/);
    expect(t.launches()[0].command).not.toContain(token as string);
    expect(t.launches()[0].command).toMatch(/^setsid nohup bash -lc .* > \/dev\/null 2>&1 < \/dev\/null &$/);
    expect(t.seen.scripts[0]).toContain(`OPENROUTER_API_KEY='${token}'`);
    expect(t.seen.scripts[0]).toContain("pi --mode json --provider openrouter --model 'test/pi-model'");
    expect(t.seen.scripts[0]).not.toContain("--continue");
    expect(t.sandbox.files.get("/tmp/pi/prompt-1.txt")).toContain("A gift-wrap checkbox shows at checkout");
    expect(await t.storage("roundToken")).toBeUndefined();
    expect(await t.storage<{ jsonl: string }>("transcript:1")).toMatchObject({ jsonl: okEdit, truncated: false });

    // The PR: committed as phil, pushed only while pushBranch is set, against the default branch.
    expect(t.sandbox.execs.find((e) => e.command.startsWith("git add -A"))?.command).toContain("user.email=phil@users.noreply.github.com");
    expect(t.sandbox.execs.find((e) => e.command.startsWith("git push"))?.command).toBe("git push origin 'phil/hha-1'");
    expect(t.seen.pushBranch).toEqual(["phil/hha-1"]);
    expect(await t.storage("pushBranch")).toBeUndefined();
    expect(t.prs).toHaveLength(1);
    expect(t.prs[0]).toMatchObject({ repo: "o/r", head: "phil/hha-1", base: "main", title: "HHA-1: Gift wrap", draft: false });
    expect(t.prs[0].body).toContain("Ticket: HHA-1 (https://linear.app/acme/issue/HHA-1)");
    expect(t.sandbox.destroyed).toBe(false);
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
    expect(t.sandbox.files.get("/tmp/pi/prompt-2.txt")).toContain("Fix thing 1.");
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
    t.sandbox.scriptFirst("npm ci", { exitCode: 1, stderr: "ERESOLVE" });

    await t.drive();

    expect(await t.feed()).toContain("Install failed (exit 1); the check will be skipped");
    expect(t.sandbox.execs.some((e) => e.command === "npm test")).toBe(false);
    expect(t.calls.review[0].checkRan).toBe(false);
    expect((await t.current()).status).toBe("pr_open");
    expect(t.prs[0].body).toContain("The check was not run: install failed (exit 1)");
  });

  test("empty diff fails with No changes made", async () => {
    const t = await setup();
    t.sandbox.scriptFirst("git add -N . && git diff HEAD", { stdout: "" });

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
    expect(t.sandbox.execs.some((e) => e.command === "pkill -f '[p]i --mode json' || true")).toBe(true);
    expect(await t.storage("roundToken")).toBeUndefined();
  });

  test("a failed clone fails the run", async () => {
    const t = await setup();
    t.sandbox.scriptFirst("git clone", { exitCode: 128, stderr: "fatal: repository not found" });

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

  test("an error after the PR is recorded doesn't turn the run into a failure", async () => {
    const t = await setup({ failFeed: "PR #7 opened" });

    await t.drive();

    expect(await t.current()).toMatchObject({ status: "pr_open", outcome: "PR #7 opened", prNumber: 7 });
    expect((await getItem(db, t.item.id))?.state).toBe("pr_open");
    expect(t.sandbox.destroyed).toBe(false);
  });

  test("a branch that already exists on GitHub gets the next free suffix", async () => {
    const t = await setup({ existingBranches: ["phil/hha-1", "phil/hha-1-2"] });

    await t.drive();

    expect(t.sandbox.execs.some((e) => e.command === "git branch -m 'phil/hha-1-3'")).toBe(true);
    expect(t.seen.pushBranch).toEqual(["phil/hha-1-3"]);
    expect(t.prs[0].head).toBe("phil/hha-1-3");
    expect((await t.current()).branch).toBe("phil/hha-1-3");
  });
});
