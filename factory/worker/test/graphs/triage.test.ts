import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { otherComment, queuedComment, questionsComment, statusComment } from "../../src/comments";
import type { ProjectContext } from "../../src/context";
import { type Item, type Path, type Project, appendEvent, createProject, getItem, listEvents, upsertItem } from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";
import type { Env } from "../../src/env";
import { PostFailedError, runTriage, type TriageDeps } from "../../src/graphs/triage";
import { JudgeError, type JudgeDeps, type Readiness, type Triage, ticketText } from "../../src/judge/judge";
import type { PlanningOptions, Ticket, TicketAdapter } from "../../src/tickets/types";

const db = d1Sql(env.DB);
const PHIL = "phil-bot";
let project: Project;

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
  project = await createProject(db, {
    name: "Triage",
    sourceKind: "github",
    sourceRef: "acme/triage",
    repo: "acme/triage",
    status: "active",
    specMd: "A tea shop.",
    contextMd: "Next.js storefront.",
    policyMd: "Card data never touches our servers.",
    settings: {},
  });
});

// A ticket system in memory: records every call, and posts Phil's comments onto the ticket.
class FakeAdapter implements TicketAdapter {
  readonly posted: { externalId: string; body: string; id: string }[] = [];
  getCalls = 0;
  failPost = false;
  private next = 1;

  constructor(public ticket: Ticket) {}

  async getTicket(externalId: string): Promise<Ticket> {
    this.getCalls++;
    expect(externalId).toBe(this.ticket.externalId);
    return structuredClone(this.ticket);
  }
  async postComment(externalId: string, body: string): Promise<{ id: string }> {
    if (this.failPost) throw new Error("ticket system is down");
    const id = `phil-c${this.next++}`;
    this.posted.push({ externalId, body, id });
    this.ticket.comments.push({ id, author: { id: PHIL, isBot: true }, body, createdAt: new Date().toISOString(), trusted: true });
    return { id };
  }
  // A human reply on the ticket.
  reply(body: string): void {
    this.ticket.comments.push({ id: `h${this.next++}`, author: { id: "alice", isBot: false }, body, createdAt: new Date().toISOString(), trusted: true });
  }
  async searchTickets(): Promise<Ticket[]> {
    throw new Error("not used");
  }
  async recentOpenTickets(): Promise<Ticket[]> {
    throw new Error("not used");
  }
  async createTicket(): Promise<Ticket> {
    throw new Error("not used");
  }
  async addLabel(): Promise<void> {
    throw new Error("not used");
  }
  async removeLabel(): Promise<void> {
    throw new Error("not used");
  }
  async findTicket(): Promise<Ticket | null> {
    throw new Error("not used");
  }
  async listTickets(): Promise<Ticket[]> {
    throw new Error("not used");
  }
  async listPlanning(): Promise<PlanningOptions> {
    throw new Error("not used");
  }
  async listStatuses(): Promise<never> {
    throw new Error("not used");
  }
  async getStatus(): Promise<never> {
    throw new Error("not used");
  }
  async setStatus(): Promise<never> {
    throw new Error("not used");
  }
  async hasComment(): Promise<never> {
    throw new Error("not used");
  }
  async validateChanges(): Promise<void> {
    throw new Error("not used");
  }
  async updateTicket(): Promise<Ticket> {
    throw new Error("not used");
  }
}

type TriageStep = Triage | JudgeError;
type ReadinessStep = Readiness | JudgeError;

// A judge that answers from scripts and records what it was given.
function fakeJudge(triages: TriageStep[], readinesses: ReadinessStep[]) {
  const calls = {
    triage: [] as { deps: JudgeDeps; ticket: Ticket; ctx: ProjectContext }[],
    readiness: [] as {
      deps: JudgeDeps;
      ticket: Ticket;
      path: Path;
      previousQuestions?: string[];
      agreedGoal?: { title: string; body: string };
    }[],
  };
  const judge = {
    async triage(deps: JudgeDeps, ticket: Ticket, ctx: ProjectContext): Promise<Triage> {
      calls.triage.push({ deps, ticket, ctx });
      const next = triages.shift();
      if (!next) throw new Error("triage script exhausted");
      if (next instanceof JudgeError) throw next;
      return next;
    },
    async readiness(
      deps: JudgeDeps,
      ticket: Ticket,
      _ctx: ProjectContext,
      path: Path,
      previousQuestions?: string[],
      agreedGoal?: { title: string; body: string },
    ): Promise<Readiness> {
      calls.readiness.push({ deps, ticket, path, previousQuestions, agreedGoal });
      const next = readinesses.shift();
      if (!next) throw new Error("readiness script exhausted");
      if (next instanceof JudgeError) throw next;
      return next;
    },
  };
  return { judge, calls };
}

const SUMMARY = "A gift-wrap tickbox on the checkout page.";
const READY: Readiness = { ready: true, questions: [], missing: [], summary: SUMMARY };
const notReady = (...questions: string[]): Readiness => ({ ready: false, questions, missing: questions.map((q) => `answer to ${q}`) });
const triaged = (path: Path): Triage => ({ path, reasons: [`${path} reason`] });

async function setup(judge: ReturnType<typeof fakeJudge>["judge"], ticketOverrides: Partial<Ticket> = {}) {
  const externalId = crypto.randomUUID();
  const ticket: Ticket = {
    externalId,
    externalKey: "#1",
    url: `https://github.com/acme/triage/issues/${externalId}`,
    title: "Add a gift-wrap option at checkout",
    body: "Customers can tick 'gift wrap' on the checkout page.",
    labels: ["phil"],
    state: "open",
    author: "alice",
    comments: [],
    planning: { status: null, priority: null, estimate: null, dueDate: null, project: null, milestone: null, cycle: null, updatedAt: "" },
    ...ticketOverrides,
  };
  const adapter = new FakeAdapter(ticket);
  const { item } = await upsertItem(db, project.id, {
    kind: "github",
    externalId,
    externalKey: ticket.externalKey,
    externalUrl: ticket.url,
    title: ticket.title,
  });
  // Each run gets the item fresh from D1, as the ProjectAgent will.
  const run = async () => {
    const current = (await getItem(db, item.id)) as Item;
    const deps: TriageDeps = { env: env as unknown as Env, db, project, item: current, adapter, judge, philAuthorIds: new Set([PHIL]) };
    return runTriage(deps);
  };
  const load = async () => (await getItem(db, item.id)) as Item;
  const kinds = async () => (await listEvents(db, item.id)).map((e) => e.kind);
  return { adapter, item, run, load, kinds };
}

describe("triage graph", () => {
  test("a clear ticket goes triaging→checking→ready and posts one queued comment", async () => {
    const { judge, calls } = fakeJudge([triaged("full")], [READY]);
    const { adapter, item, run, load, kinds } = await setup(judge);
    expect(item.state).toBe("triaging");

    expect(await run()).toBe("ready");

    const after = await load();
    expect(after).toMatchObject({ state: "ready", path: "full", pathReasons: ["full reason"], openQuestions: [] });
    expect(adapter.posted).toHaveLength(1);
    expect(adapter.posted[0].externalId).toBe(item.externalId);
    expect(adapter.posted[0].body).toBe(`Queued (full path): ${SUMMARY}`);
    expect(await kinds()).toEqual(["triaged", "checked", "comment_posted", "ready"]);
    expect(calls.triage).toHaveLength(1);
    expect(calls.readiness).toHaveLength(1);
    // The judge is tagged with the item, and given the project's context.
    expect(calls.triage[0].deps.tag).toEqual({ item: item.id });
    expect(calls.triage[0].ctx.sections.map((s) => s.label)).toEqual(["Spec", "Context", "Policy"]);
  });

  test("a vague ticket posts one questions comment, becomes waiting, and records comment_posted with the comment id", async () => {
    const { judge } = fakeJudge([triaged("quick")], [notReady("Which page?", "What copy?")]);
    const { adapter, item, run, load, kinds } = await setup(judge);

    expect(await run()).toBe("waiting");

    expect(adapter.posted).toHaveLength(1);
    expect(adapter.posted[0].body).toBe("I can't start this yet. I need:\n\n1. Which page?\n2. What copy?");
    const after = await load();
    expect(after).toMatchObject({ state: "waiting", path: "quick", openQuestions: ["Which page?", "What copy?"] });
    expect(await kinds()).toEqual(["triaged", "checked", "comment_posted", "asked"]);
    const posted = (await listEvents(db, item.id)).find((e) => e.kind === "comment_posted");
    expect(posted?.detail).toEqual({ commentId: adapter.posted[0].id });
  });

  test("a recheck after an answer resumes at load_ticket and becomes ready", async () => {
    const { judge, calls } = fakeJudge([triaged("full"), triaged("full")], [notReady("Which page?"), READY]);
    const { adapter, item, run, load, kinds } = await setup(judge);

    expect(await run()).toBe("waiting");
    expect(adapter.getCalls).toBe(1);

    adapter.reply("The checkout page.");
    // runTriage builds a new D1CheckpointSaver each call, so only D1 carries the paused thread across.
    expect(await run()).toBe("ready");

    // Resumed at load_ticket: the ticket was fetched again and both judgements reran on the new text.
    expect(adapter.getCalls).toBe(2);
    expect(calls.triage).toHaveLength(2);
    expect(calls.readiness).toHaveLength(2);
    expect(calls.readiness[1].ticket.comments.map((c) => c.body)).toContain("The checkout page.");
    // The re-check is told what Phil asked last time.
    expect(calls.readiness[1].previousQuestions).toEqual(["Which page?"]);
    // Phil's own comments are left out of the ticket text, by author and by recorded comment ID.
    const phil = calls.readiness[1].deps.phil;
    expect(phil?.authorIds?.has(PHIL)).toBe(true);
    expect(phil?.commentIds?.has(adapter.posted[0].id)).toBe(true);
    const text = ticketText(calls.readiness[1].ticket, 24_000, phil?.authorIds, phil?.commentIds);
    expect(text).toContain("The checkout page.");
    expect(text).not.toContain("I can't start this yet");

    // Resuming did not repeat the questions comment: one questions comment, then one queued comment.
    expect(adapter.posted.map((p) => p.body)).toEqual([
      "I can't start this yet. I need:\n\n1. Which page?",
      `Queued (full path): ${SUMMARY}`,
    ]);
    expect(await load()).toMatchObject({ state: "ready", openQuestions: [] });
    expect(await kinds()).toEqual([
      "triaged",
      "checked",
      "comment_posted",
      "asked",
      "triaged",
      "checked",
      "comment_posted",
      "ready",
    ]);
    expect(item.threadId).toBe(`item:${item.id}`);
  });

  test("the item's latest chat_goal is passed to readiness; without one, none is", async () => {
    const { judge, calls } = fakeJudge([triaged("full"), triaged("full")], [READY, READY]);
    const { item, run } = await setup(judge);
    await appendEvent(db, item.id, "chat_goal", { chatId: "c1", title: "Old goal", body: "Old body." });
    await appendEvent(db, item.id, "chat_goal", { chatId: "c2", title: "Add gift wrap", body: "Gift wrap at checkout." });
    await run();
    expect(calls.readiness[0].agreedGoal).toEqual({ title: "Add gift wrap", body: "Gift wrap at checkout." });

    const other = await setup(judge);
    await other.run();
    expect(calls.readiness[1].agreedGoal).toBeUndefined();
  });

  test("high_risk passes path to readiness", async () => {
    const { judge, calls } = fakeJudge([triaged("high_risk")], [READY]);
    const { adapter, run } = await setup(judge);

    expect(await run()).toBe("ready");
    expect(calls.readiness[0].path).toBe("high_risk");
    expect(adapter.posted[0].body).toBe(`Queued (high-risk path): ${SUMMARY}`);
  });

  test("a ready verdict without a summary falls back to the ticket title", async () => {
    const { judge } = fakeJudge([triaged("quick")], [{ ready: true, questions: [], missing: [] }]);
    const { adapter, run } = await setup(judge);

    expect(await run()).toBe("ready");
    expect(adapter.posted.map((p) => p.body)).toEqual(["Queued (quick path): Add a gift-wrap option at checkout"]);
  });

  test("each pass posts at most one comment", async () => {
    const { judge } = fakeJudge(
      [triaged("full"), triaged("full"), triaged("full")],
      [notReady("Which page?", "What copy?", "Which countries?"), notReady("What copy?"), READY],
    );
    const { adapter, run } = await setup(judge);

    const counts: number[] = [];
    for (const expected of ["waiting", "waiting", "ready"]) {
      const before = adapter.posted.length;
      adapter.reply("More detail.");
      expect(await run()).toBe(expected);
      counts.push(adapter.posted.length - before);
    }
    expect(counts).toEqual([1, 1, 1]);
    expect(adapter.posted[1].body).toBe("I can't start this yet. I need:\n\n1. What copy?");
  });

  test("postComment failure leaves the item checking with a post_failed event, and the pass fails", async () => {
    const { judge } = fakeJudge([triaged("full"), triaged("full")], [notReady("Which page?"), notReady("Which page?")]);
    const { adapter, item, run, load, kinds } = await setup(judge);
    adapter.failPost = true;

    // The failure reaches the caller (the alarm's backoff), after `post_failed` is recorded.
    const error = await run().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(PostFailedError);
    expect((error as Error).message).toContain("ticket system is down");
    expect(adapter.posted).toHaveLength(0);
    const after = await load();
    expect(after.state).toBe("checking");
    expect(after.openQuestions).toEqual([]);
    expect(await kinds()).toEqual(["triaged", "checked", "post_failed"]);
    const failed = (await listEvents(db, item.id)).find((e) => e.kind === "post_failed");
    expect(failed?.detail).toMatchObject({ error: "ticket system is down" });

    // The thread is not stuck: a later run retries and posts once.
    adapter.failPost = false;
    expect(await run()).toBe("waiting");
    expect(adapter.posted).toHaveLength(1);
    expect(await load()).toMatchObject({ state: "waiting", openQuestions: ["Which page?"] });
  });

  test("JudgeError leaves state unchanged, posts nothing, records check_failed", async () => {
    const { judge } = fakeJudge(
      [triaged("full"), triaged("full")],
      [new JudgeError("readiness: invalid structured output after 2 attempts", "readiness"), READY],
    );
    const { adapter, item, run, load, kinds } = await setup(judge);

    expect(await run()).toBe("triaging");
    expect(adapter.posted).toHaveLength(0);
    expect((await load()).state).toBe("triaging");
    expect(await kinds()).toEqual(["triaged", "check_failed"]);
    const failed = (await listEvents(db, item.id)).find((e) => e.kind === "check_failed");
    expect(failed?.detail).toMatchObject({ step: "readiness" });

    // The thread is not stuck: a later run completes.
    expect(await run()).toBe("ready");
    expect(adapter.posted).toHaveLength(1);
  });

  test("a readiness JudgeError on a re-check keeps the old path and reasons", async () => {
    const { judge } = fakeJudge(
      [triaged("quick"), triaged("high_risk")],
      [READY, new JudgeError("readiness: invalid structured output after 2 attempts", "readiness")],
    );
    const { adapter, run, load, kinds } = await setup(judge);

    expect(await run()).toBe("ready");
    expect(await load()).toMatchObject({ state: "ready", path: "quick", pathReasons: ["quick reason"] });

    adapter.reply("Actually, this should also store the card for next time.");
    expect(await run()).toBe("ready");

    expect(await load()).toMatchObject({ state: "ready", path: "quick", pathReasons: ["quick reason"] });
    expect(adapter.posted).toHaveLength(1);
    expect((await kinds()).slice(-2)).toEqual(["triaged", "check_failed"]);
  });

  test("JudgeError on a recheck leaves a waiting item waiting", async () => {
    const { judge } = fakeJudge(
      [triaged("full"), new JudgeError("triage: invalid structured output after 2 attempts", "triage"), triaged("full")],
      [notReady("Which page?"), READY],
    );
    const { adapter, run, load } = await setup(judge);

    expect(await run()).toBe("waiting");
    adapter.reply("The checkout page.");
    expect(await run()).toBe("waiting");
    expect(adapter.posted).toHaveLength(1);
    expect(await load()).toMatchObject({ state: "waiting", openQuestions: ["Which page?"] });

    expect(await run()).toBe("ready");
    expect(adapter.posted).toHaveLength(2);
  });

  test("an unexpected error on a recheck propagates, and the next run starts a fresh pass", async () => {
    const { judge } = fakeJudge([triaged("full"), triaged("full")], [notReady("Which page?"), READY]);
    const { adapter, run } = await setup(judge);

    expect(await run()).toBe("waiting");
    const getTicket = adapter.getTicket.bind(adapter);
    adapter.getTicket = async () => {
      throw new Error("network down");
    };
    await expect(run()).rejects.toThrow("network down");

    adapter.getTicket = getTicket;
    expect(await run()).toBe("ready");
    expect(adapter.posted).toHaveLength(2);
  });

  test("triage reruns on recheck and can change the path", async () => {
    const { judge, calls } = fakeJudge([triaged("quick"), triaged("high_risk")], [notReady("Does this touch payments?"), READY]);
    const { adapter, run, load } = await setup(judge);

    expect(await run()).toBe("waiting");
    expect((await load()).path).toBe("quick");

    adapter.reply("Yes, it adds a charge to the card payment.");
    expect(await run()).toBe("ready");

    expect(calls.triage).toHaveLength(2);
    expect(calls.readiness.map((c) => c.path)).toEqual(["quick", "high_risk"]);
    expect(await load()).toMatchObject({ path: "high_risk", pathReasons: ["high_risk reason"] });
    expect(adapter.posted[1].body).toBe(`Queued (high-risk path): ${SUMMARY}`);
  });
});

describe("comment text", () => {
  test("questionsComment numbers the questions", () => {
    expect(questionsComment(["Which page?", "What copy?"])).toBe("I can't start this yet. I need:\n\n1. Which page?\n2. What copy?");
  });

  test("queuedComment names the path", () => {
    expect(queuedComment("quick", "Fix the typo.")).toBe("Queued (quick path): Fix the typo.");
    expect(queuedComment("full", "Gift wrap.")).toBe("Queued (full path): Gift wrap.");
    expect(queuedComment("high_risk", "Card refunds.")).toBe("Queued (high-risk path): Card refunds.");
  });

  test("statusComment says where the item stands", () => {
    const base = { path: "full", openQuestions: [] } as unknown as Item;
    expect(statusComment({ ...base, state: "waiting", openQuestions: ["Which page?"] })).toContain("1. Which page?");
    expect(statusComment({ ...base, state: "ready" })).toContain("full path");
    expect(statusComment({ ...base, state: "checking" })).toMatch(/checking/i);
    expect(statusComment({ ...base, state: "dropped" })).toMatch(/not tracking/i);
  });

  test("otherComment says what Phil can do", () => {
    const text = otherComment();
    expect(text).toContain("@phil recheck");
    expect(text).toContain("@phil status");
    expect(text).toContain("`phil` label");
  });
});
