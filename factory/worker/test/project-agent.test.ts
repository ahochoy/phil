import { applyD1Migrations, runDurableObjectAlarm, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test, vi } from "vitest";
import { otherComment, retryComment, statusComment, untrackedComment } from "../src/comments";
import * as builds from "../src/builds";
import type { RunAgentStub } from "../src/builds";
import { type ChangeRow, proposeChanges } from "../src/chat/changes";
import {
  type Item,
  type Project,
  type Run,
  appendEvent,
  createChat,
  createProject,
  createRun,
  getItem,
  getItemByExternal,
  getProject,
  getRun,
  itemAttention,
  listEvents,
  listRunEvents,
  listRuns,
  setItem,
  updateProject,
  updateRun,
  upsertItem,
} from "../src/db/repo";
import { getAttachment, insertAttachment } from "../src/db/repo";
import { type SqlDb, d1Sql } from "../src/db/sql";
import { enqueueTicketUpdates, markDelivered, markFailed, syncStateOf } from "../src/db/ticket-updates";
import type { Env } from "../src/env";
import { chatHistory } from "../src/graphs/chat";
import { JudgeError, type MentionIntent, type Readiness, type Triage } from "../src/judge/judge";
import { COALESCE_MS, type ProjectAgent, adapterFor } from "../src/project-agent";
import { SWEEP_COMMAND } from "../src/run/commands";
import type { RevisionEnded, RunStartInput } from "../src/run/contract";
import type { PrClient } from "../src/run/github-pr";
import { RunAgent } from "../src/run/run-agent";
import type { PlanningOptions, PrEvent, Ticket, TicketAdapter, TicketEvent } from "../src/tickets/types";
import { FakeSandbox } from "./support/fake-sandbox";
import { FakeTicketAdapter, LINEAR_STATUSES, linearTicket } from "./support/fake-ticket-adapter";
import { FactoryBudgetError, FactoryBudgetUnavailableError } from "../src/budget/hold";
import { WEEK_REFUSAL, fakeLedger } from "./support/fake-ledger";

const db = d1Sql(env.DB);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

// A ticket system in memory. Tickets appear on first use, open and labelled `phil` unless set otherwise.
class FakeAdapter implements TicketAdapter {
  readonly tickets = new Map<string, Ticket>();
  readonly posted: { externalId: string; body: string; id: string }[] = [];
  getCalls = 0;
  failGet: Error | null = null;
  failPost: Error | null = null;
  private next = 1;

  ticket(externalId: string, overrides: Partial<Ticket> = {}): Ticket {
    const existing = this.tickets.get(externalId);
    const ticket: Ticket = existing ?? {
      externalId,
      externalKey: `#${externalId}`,
      url: `https://tickets.test/${externalId}`,
      title: "Add a gift-wrap option at checkout",
      body: "Customers can tick 'gift wrap' on the checkout page.",
      labels: ["phil"],
      state: "open",
      author: "alice",
      comments: [],
      planning: { status: null, priority: null, estimate: null, dueDate: null, project: null, milestone: null, cycle: null, updatedAt: "" },
    };
    Object.assign(ticket, overrides);
    this.tickets.set(externalId, ticket);
    return ticket;
  }
  async getTicket(externalId: string): Promise<Ticket> {
    this.getCalls++;
    if (this.failGet) throw this.failGet;
    return structuredClone(this.ticket(externalId));
  }
  async postComment(externalId: string, body: string): Promise<{ id: string }> {
    if (this.failPost) throw this.failPost;
    const id = `phil-c${this.next++}`;
    this.posted.push({ externalId, body, id });
    return { id };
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
  // A Stop's label removals, delivered at once.
  async removeLabel(): Promise<void> {}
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
  async hasComment(): Promise<null> {
    return null;
  }
  async validateChanges(): Promise<void> {
    throw new Error("not used");
  }
  async updateTicket(): Promise<Ticket> {
    throw new Error("not used");
  }
}

// A Stop that keeps the item in the queue and writes no status: what a build-slot test needs.
const KEEP_STOP = { reason: "Stopping this for now", statusId: null, keepInQueue: true };

const READY: Readiness = { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." };

// Judgement calls answered from scripts: triage defaults to quick, readiness to ready; every mention
// classification must be scripted.
function fakeJudge() {
  const calls = { triage: 0, readiness: 0, classify: [] as string[] };
  const script = {
    // A JudgeError, or another error a judge call raises (a factory budget refusal, an unreachable Ledger).
    triage: [] as (Triage | Error)[],
    readiness: [] as (Readiness | Error)[],
    // An Error is thrown by that classification (an unreachable Ledger, say).
    intents: [] as (MentionIntent["intent"] | Error)[],
  };
  const judge = {
    async triage(): Promise<Triage> {
      calls.triage++;
      const next = script.triage.shift() ?? { path: "quick", reasons: ["small change"] };
      if (next instanceof Error) throw next;
      return next;
    },
    async readiness(): Promise<Readiness> {
      calls.readiness++;
      const next = script.readiness.shift() ?? READY;
      // A JudgeError, or a plain Error such as a provider 429 or timeout.
      if (next instanceof Error) throw next;
      return next;
    },
    async classifyMention(_deps: unknown, text: string): Promise<MentionIntent> {
      calls.classify.push(text);
      const intent = script.intents.shift();
      if (!intent) throw new Error("classifyMention script exhausted");
      if (intent instanceof Error) throw intent;
      return { intent };
    },
  };
  return { judge, calls, script };
}

// Run agents that record what the project asks of them and update the run (and item) rows as the real
// ones would, at once: start runs the run, answer, raiseBudget and release queue it, stop ends it.
function fakeRunAgents() {
  const calls: { runId: string; call: string; args: unknown[] }[] = [];
  // Calls that fail as if the run agent couldn't be reached, counted down per call.
  const faults = { start: 0, stop: 0, nudge: 0, answer: 0, resumeFromFactoryBudget: 0 };
  const unreachable = (call: keyof typeof faults) => {
    if (faults[call] > 0) {
      faults[call]--;
      throw new Error("Network connection lost.");
    }
  };
  const stub = (runId: string): RunAgentStub => {
    const record = (call: string, ...args: unknown[]) => calls.push({ runId, call, args });
    const run = async () => (await getRun(db, runId)) as Run;
    return {
      async start(id: string, input?: RunStartInput) {
        // A revision's start carries the revision; a build's carries nothing.
        if (input) record("start", id, input);
        else record("start", id);
        unreachable("start");
        await updateRun(db, id, { status: "running", startedAt: (await run()).startedAt ?? Date.now() });
        await setItem(db, (await run()).itemId, { state: "building" });
      },
      async answer(text: string) {
        record("answer", text);
        unreachable("answer");
        const r = await run();
        if (r.status !== "needs_you" || r.questionKind !== "ask") return { ok: false, refused: "This run isn't waiting for an answer" };
        await updateRun(db, runId, { status: "queued", question: null, questionKind: null });
        return { ok: true };
      },
      async nudge(text: string, from: "user" | "ticket") {
        record("nudge", text, from);
        unreachable("nudge");
        return { ok: true };
      },
      async stop(reason: string) {
        record("stop", reason);
        unreachable("stop");
        await updateRun(db, runId, { status: "stopped" });
      },
      async raiseBudget(usd: number) {
        record("raiseBudget", usd);
        const r = await run();
        if (r.status !== "needs_you" || r.questionKind !== "budget") return { ok: false, refused: "This run isn't waiting on its budget" };
        await updateRun(db, runId, { status: "queued", budgetUsd: usd, question: null, questionKind: null });
        return { ok: true };
      },
      async resumeFromFactoryBudget() {
        record("resumeFromFactoryBudget");
        unreachable("resumeFromFactoryBudget");
        const r = await run();
        if (r.status !== "needs_you" || r.questionKind !== "factory_budget") return { ok: false, refused: "This run isn't waiting on the factory budget" };
        await updateRun(db, runId, { status: "queued", question: null, questionKind: null });
        return { ok: true };
      },
      async hold() {
        record("hold");
        return { ok: true };
      },
      async release() {
        record("release");
        if ((await run()).status === "held") await updateRun(db, runId, { status: "queued" });
      },
    };
  };
  const of = (call: string) => calls.filter((c) => c.call === call);
  return { calls, faults, stub, of };
}

// GitHub as far as a retry or a revision asks it: the state of a pull request, its branch and its link.
function fakeGithub() {
  const pr = { state: "open" as "open" | "closed", merged: false, headRef: "phil/hh-7", url: "https://github.com/acme/shop/pull/7" };
  const github: PrClient = {
    async branchExists() {
      throw new Error("not used");
    },
    async openPullRequest() {
      throw new Error("not used");
    },
    async getPullRequest() {
      return { ...pr };
    },
    async defaultBranch() {
      throw new Error("not used");
    },
    async commentOnPullRequest() {
      throw new Error("not used");
    },
  };
  return { github, pr };
}

async function setup(kind: "github" | "linear" = "github") {
  const project = await createProject(db, {
    name: "Agent",
    sourceKind: kind,
    sourceRef: kind === "github" ? `acme/${crypto.randomUUID()}` : crypto.randomUUID(),
    repo: "acme/shop",
    status: "active",
    specMd: "A tea shop.",
    contextMd: "",
    policyMd: "",
    settings: {},
  });
  const stub = env.PROJECT_AGENT.getByName(project.id);
  const adapter = new FakeAdapter();
  const { judge, calls, script } = fakeJudge();
  const clock = { t: Date.now() };
  // Faults injected into the agent's database writes.
  const faults = {
    triageErrorWrite: false,
    projectRead: 0,
    // Run once, just before the agent's next write that stops a run: someone else's write, interleaved.
    beforeRunStop: undefined as (() => Promise<unknown>) | undefined,
    // The spend of the factory's last ended runs, as the build estimate reads it (the shared test
    // database holds other tests' runs).
    endedRuns: undefined as number[] | undefined,
    // Reading that spend fails (D1 unavailable).
    endedRunsFail: false,
    // Reading a chat fails (a chat report can't be written).
    chatRead: false,
  };
  const agentDb: SqlDb = {
    ...db,
    async all<T>(sql: string, params: unknown[]) {
      if (faults.endedRunsFail && sql.startsWith("SELECT spent_usd FROM runs WHERE ended_at IS NOT NULL")) throw new Error("D1 unavailable");
      if (faults.endedRuns && sql.startsWith("SELECT spent_usd FROM runs WHERE ended_at IS NOT NULL")) {
        return faults.endedRuns.map((spent_usd) => ({ spent_usd })) as T[];
      }
      return db.all<T>(sql, params);
    },
    async first<T>(sql: string, params: unknown[]) {
      if (faults.projectRead > 0 && sql.startsWith("SELECT * FROM projects")) {
        faults.projectRead--;
        throw new Error("D1 unavailable");
      }
      if (faults.chatRead && sql.startsWith("SELECT * FROM chats")) throw new Error("D1 unavailable");
      return db.first<T>(sql, params);
    },
    async run(sql: string, params: unknown[]) {
      // appendEvent's params are [id, itemId, at, kind, detail].
      if (faults.triageErrorWrite && sql.startsWith("INSERT INTO item_events") && params[3] === "triage_error") {
        throw new Error("D1 unavailable");
      }
      if (faults.beforeRunStop && sql.startsWith("UPDATE runs SET") && params.includes("stopped")) {
        const hook = faults.beforeRunStop;
        faults.beforeRunStop = undefined;
        await hook();
      }
      return db.run(sql, params);
    },
  };
  const runs = fakeRunAgents();
  const gh = fakeGithub();
  const ledger = fakeLedger();
  await runInDurableObject(stub, (agent: ProjectAgent) => {
    agent.hooks = {
      adapter: () => adapter,
      judge,
      now: () => clock.t,
      db: agentDb,
      runAgent: runs.stub,
      github: gh.github,
      ledger: ledger.ledger,
    };
  });
  const alarmAt = () => runInDurableObject(stub, (_agent: ProjectAgent, state) => state.storage.getAlarm());

  const event = (kind: TicketEvent["kind"], externalId: string, extra: Partial<TicketEvent> = {}): TicketEvent => {
    const ticket = adapter.ticket(externalId);
    return {
      deliveryId: crypto.randomUUID(),
      kind,
      source: { kind: project.sourceKind, ref: project.sourceRef },
      ticket: { externalId, externalKey: ticket.externalKey, url: ticket.url, title: ticket.title },
      actor: { id: "alice", isBot: false, isPhil: false, trusted: true },
      ...extra,
    };
  };
  const send = (e: TicketEvent) => stub.handleEvent(project.id, e);
  const comment = (externalId: string, body: string, extra: Partial<TicketEvent> = {}) =>
    event("commented", externalId, { commentId: crypto.randomUUID(), commentBody: body, ...extra });
  const mention = (externalId: string, body: string, extra: Partial<TicketEvent> = {}) =>
    event("mention", externalId, { commentId: crypto.randomUUID(), commentBody: body, ...extra });
  const item = async (externalId: string) => getItemByExternal(db, project.id, project.sourceKind, externalId);
  // An item already tracked, in the given state.
  const existing = async (state: Item["state"], patch: Partial<Item> = {}) => {
    const externalId = String(Math.floor(Math.random() * 1e9));
    const ticket = adapter.ticket(externalId);
    const { item: created } = await upsertItem(db, project.id, {
      kind: project.sourceKind,
      externalId,
      externalKey: ticket.externalKey,
      externalUrl: ticket.url,
      title: ticket.title,
    });
    await setItem(db, created.id, { state, ...patch });
    return (await getItem(db, created.id)) as Item;
  };
  const kinds = async (itemId: string) => (await listEvents(db, itemId)).map((e) => e.kind);
  const advance = (ms: number) => {
    clock.t += ms;
  };
  const alarm = () => runDurableObjectAlarm(stub);
  // The item's runs, oldest attempt first.
  const runsOf = (itemId: string) => listRuns(db, itemId);
  // A ticket labelled phil and taken through triage (judged ready).
  const triage = async (externalId: string) => {
    await send(event("labeled", externalId, { label: "phil" }));
    advance(COALESCE_MS);
    await alarm();
    return (await item(externalId)) as Item;
  };
  return {
    project,
    stub,
    adapter,
    judge,
    calls,
    script,
    clock,
    faults,
    runs,
    gh,
    ledger,
    alarmAt,
    event,
    send,
    comment,
    mention,
    item,
    existing,
    kinds,
    advance,
    alarm,
    runsOf,
    triage,
  };
}

describe("ProjectAgent", { timeout: 30_000 }, () => {
  test("a repeated deliveryId is ignored", async () => {
    const t = await setup();
    const labeled = t.event("labeled", "101", { label: "phil" });
    await t.send(labeled);
    const item = (await t.item("101")) as Item;
    expect(item.state).toBe("checking");

    // Dropped since; the redelivery of the old label event must not revive it.
    await setItem(db, item.id, { state: "dropped", pendingSince: null });
    await t.send(labeled);

    expect((await t.item("101"))?.state).toBe("dropped");
    expect(await t.kinds(item.id)).toEqual(["entered"]);
  });

  test("events with actor.isPhil or a comment id in philCommentIds are ignored", async () => {
    const t = await setup();
    const item = await t.existing("waiting");
    await appendEvent(db, item.id, "comment_posted", { commentId: "phil-old" });

    await t.send(t.comment(item.externalId, "I can't start this yet.", { actor: { id: "phil-bot", isBot: true, isPhil: true, trusted: true } }));
    // A comment Phil posted, delivered with an actor that doesn't look like Phil.
    await t.send(t.comment(item.externalId, "Queued.", { commentId: "phil-old" }));

    expect((await t.item(item.externalId))?.pendingSince).toBeNull();
    expect(await t.kinds(item.id)).toEqual(["comment_posted"]);
  });

  test("Phil's own comment that contains @phil is ignored before its kind is considered", async () => {
    const t = await setup();
    const item = await t.existing("waiting");

    await t.send(t.mention(item.externalId, "Say @phil status to see where this stands.", { actor: { id: "phil-bot", isBot: true, isPhil: true, trusted: true } }));

    expect(t.calls.classify).toEqual([]);
    expect(t.adapter.posted).toEqual([]);
    expect((await t.item(item.externalId))?.pendingSince).toBeNull();
  });

  test("bot comments don't wake a waiting item", async () => {
    const t = await setup();
    const item = await t.existing("waiting");
    const bot = { id: "ci-bot", isBot: true, isPhil: false, trusted: true };

    await t.send(t.comment(item.externalId, "Build passed.", { actor: bot }));
    await t.send(t.mention(item.externalId, "cc @phil", { actor: bot }));

    expect((await t.item(item.externalId))?.pendingSince).toBeNull();
    expect(t.calls.classify).toEqual([]);
    expect(await t.alarm()).toBe(false);
  });

  test("three human comments within COALESCE_MS produce one runTriage", async () => {
    const t = await setup();
    const item = await t.existing("waiting", { path: "quick", openQuestions: ["Which page?"] });
    const start = t.clock.t;

    await t.send(t.comment(item.externalId, "The checkout page."));
    t.advance(30_000);
    await t.send(t.comment(item.externalId, "Also the cart."));
    t.advance(30_000);
    await t.send(t.comment(item.externalId, "That's all."));
    // pending_since is the time of the LAST waking event.
    expect((await t.item(item.externalId))?.pendingSince).toBe(start + 60_000);

    // Not yet COALESCE_MS after the last comment: the alarm runs nothing and reschedules.
    t.advance(COALESCE_MS - 1);
    expect(await t.alarm()).toBe(true);
    expect(t.calls.triage).toBe(0);

    t.advance(1);
    expect(await t.alarm()).toBe(true);
    expect(t.calls.triage).toBe(1);
    const after = (await t.item(item.externalId)) as Item;
    // Ready, and with the build slot free, building.
    expect(after).toMatchObject({ state: "building", pendingSince: null });
    expect(t.adapter.posted.map((p) => p.externalId)).toEqual([item.externalId]);
    // Nothing left to run, so no alarm is left either.
    expect(await t.alarm()).toBe(false);
  });

  test("labeled phil creates an item and schedules triage", async () => {
    const t = await setup();
    await t.send(t.event("labeled", "201", { label: "bug" }));
    expect(await t.item("201")).toBeNull();

    await t.send(t.event("labeled", "201", { label: "phil" }));
    const item = (await t.item("201")) as Item;
    expect(item).toMatchObject({ state: "checking", pendingSince: t.clock.t });
    expect(await t.kinds(item.id)).toEqual(["entered"]);

    t.advance(COALESCE_MS);
    await t.alarm();
    expect(t.calls.triage).toBe(1);
    expect((await t.item("201"))?.state).toBe("building");
    expect(t.adapter.posted).toHaveLength(1);
    expect(t.adapter.posted[0]).toMatchObject({ externalId: "201", body: "Queued (quick path): Gift wrap at checkout." });
  });

  test("a new item whose first check fails stays checking, not triaging", async () => {
    const t = await setup();
    t.script.triage.push(new JudgeError("triage: invalid structured output after 2 attempts", "triage"));
    await t.send(t.event("labeled", "211", { label: "phil" }));

    t.advance(COALESCE_MS);
    await t.alarm();

    const item = (await t.item("211")) as Item;
    expect(item.state).toBe("checking");
    expect(await t.kinds(item.id)).toEqual(["entered", "check_failed"]);
  });

  test("unlabeled or closed drops the item, including a ready item", async () => {
    const t = await setup();
    const ready = await t.existing("ready", { path: "full" });
    const waiting = await t.existing("waiting", { pendingSince: t.clock.t });

    await t.send(t.event("closed", ready.externalId));
    await t.send(t.event("unlabeled", waiting.externalId, { label: "phil" }));
    // Removing some other label changes nothing.
    const other = await t.existing("waiting");
    await t.send(t.event("unlabeled", other.externalId, { label: "bug" }));

    expect(await t.item(ready.externalId)).toMatchObject({ state: "dropped", pendingSince: null });
    expect(await t.item(waiting.externalId)).toMatchObject({ state: "dropped", pendingSince: null });
    expect((await t.item(other.externalId))?.state).toBe("waiting");
    // Work stopped by the ticket, then the comment saying why was posted.
    const stopped = { by: "ticket", statusId: null, keepInQueue: false };
    expect((await listEvents(db, ready.id)).map((e) => [e.kind, e.detail])).toEqual([
      ["work_stopped", stopped],
      ["dropped", { reason: "closed" }],
      ["comment_posted", { commentId: expect.any(String) }],
    ]);
    expect((await listEvents(db, waiting.id)).map((e) => [e.kind, e.detail])).toEqual([
      ["work_stopped", stopped],
      ["dropped", { reason: "unlabeled" }],
      ["comment_posted", { commentId: expect.any(String) }],
    ]);
    expect(t.adapter.posted.map((p) => p.body)).toEqual(["Stopped because the ticket was closed.", "Stopped because the phil label was removed."]);
  });

  test("Linear unlabeled while phil is still on the ticket keeps the item", async () => {
    const t = await setup("linear");
    const kept = await t.existing("waiting");
    t.adapter.ticket(kept.externalId, { labels: ["Phil", "frontend"] });
    const gone = await t.existing("waiting");
    t.adapter.ticket(gone.externalId, { labels: ["frontend"] });

    await t.send(t.event("unlabeled", kept.externalId, { label: "phil" }));
    await t.send(t.event("unlabeled", gone.externalId, { label: "phil" }));

    expect((await t.item(kept.externalId))?.state).toBe("waiting");
    expect((await t.item(gone.externalId))?.state).toBe("dropped");
  });

  test("reopened while labeled revives the same item to checking", async () => {
    const t = await setup();
    const item = await t.existing("dropped", { path: "full" });
    const unlabelled = await t.existing("dropped");
    t.adapter.ticket(unlabelled.externalId, { labels: [] });

    await t.send(t.event("reopened", item.externalId));
    await t.send(t.event("reopened", unlabelled.externalId));

    const revived = (await t.item(item.externalId)) as Item;
    expect(revived).toMatchObject({ id: item.id, state: "checking", pendingSince: t.clock.t });
    expect((await listEvents(db, item.id)).map((e) => [e.kind, e.detail])).toEqual([["revived", { reason: "reopened" }]]);
    expect((await t.item(unlabelled.externalId))?.state).toBe("dropped");
  });

  test("relabel of a dropped item revives it", async () => {
    const t = await setup();
    const item = await t.existing("dropped");

    await t.send(t.event("labeled", item.externalId, { label: "phil" }));

    expect(await t.item(item.externalId)).toMatchObject({ id: item.id, state: "checking", pendingSince: t.clock.t });
    expect(await t.kinds(item.id)).toEqual(["revived"]);

    // Triage resumes for the same item, which is found ready and built.
    t.advance(COALESCE_MS);
    await t.alarm();
    expect((await t.item(item.externalId))?.state).toBe("building");
  });

  test("paused project logs events but runs nothing; unpausing rechecks items with replies received while paused", async () => {
    const t = await setup();
    const replied = await t.existing("waiting", { openQuestions: ["Which page?"] });
    const quiet = await t.existing("waiting", { openQuestions: ["Which page?"] });

    await t.stub.setPaused(t.project.id, true);
    expect((await getProject(db, t.project.id))?.status).toBe("paused");

    await t.send(t.comment(replied.externalId, "The checkout page."));
    await t.send(t.mention(replied.externalId, "@phil status"));

    expect((await t.item(replied.externalId))?.pendingSince).toBeNull();
    expect(t.calls.classify).toEqual([]);
    expect(t.adapter.posted).toEqual([]);
    const logged = (await listEvents(db, replied.id)).filter((e) => e.kind === "received_while_paused");
    expect(logged.map((e) => e.detail.kind)).toEqual(["commented", "mention"]);

    await t.stub.setPaused(t.project.id, false);
    expect((await getProject(db, t.project.id))?.status).toBe("active");
    expect((await t.item(replied.externalId))?.pendingSince).toBe(t.clock.t);
    expect((await t.item(quiet.externalId))?.pendingSince).toBeNull();

    t.advance(COALESCE_MS);
    await t.alarm();
    expect(t.calls.triage).toBe(1);
    expect((await t.item(replied.externalId))?.state).toBe("building");
    expect((await t.item(quiet.externalId))?.state).toBe("waiting");
  });

  test("mention with intent status replies with statusComment and doesn't run triage", async () => {
    const t = await setup();
    const item = await t.existing("waiting", { openQuestions: ["Which page?"] });
    t.script.intents.push("status");

    await t.send(t.mention(item.externalId, "@phil status?"));

    expect(t.calls.classify).toEqual(["@phil status?"]);
    expect(t.adapter.posted).toEqual([{ externalId: item.externalId, body: statusComment(item), id: "phil-c1" }]);
    const events = await listEvents(db, item.id);
    expect(events.find((e) => e.kind === "comment_posted")?.detail).toEqual({ commentId: "phil-c1" });
    expect((await t.item(item.externalId))?.pendingSince).toBeNull();
    expect(t.calls.triage).toBe(0);
  });

  test("mention with intent other replies with otherComment", async () => {
    const t = await setup();
    const item = await t.existing("waiting");
    t.script.intents.push("other");

    await t.send(t.mention(item.externalId, "@phil deploy this to prod"));

    expect(t.adapter.posted.map((p) => [p.externalId, p.body])).toEqual([[item.externalId, otherComment()]]);
    expect((await listEvents(db, item.id)).find((e) => e.kind === "comment_posted")?.detail).toEqual({ commentId: "phil-c1" });
    expect((await t.item(item.externalId))?.pendingSince).toBeNull();
  });

  test("mention with pick_up on a ready item replies with its status instead of a new pass", async () => {
    const t = await setup();
    const item = await t.existing("ready", { path: "full" });
    t.script.intents.push("pick_up");

    await t.send(t.mention(item.externalId, "@phil pick this up"));

    expect(t.adapter.posted.map((p) => p.body)).toEqual([statusComment(item)]);
    expect((await t.item(item.externalId))?.pendingSince).toBeNull();
  });

  test("mention with recheck on a ready item runs a new pass", async () => {
    const t = await setup();
    const item = await t.existing("ready", { path: "full" });
    t.script.intents.push("recheck");

    await t.send(t.mention(item.externalId, "@phil recheck, the scope changed"));

    // No status reply: the item goes back to checking and is scheduled like any other wake.
    expect(t.adapter.posted).toEqual([]);
    expect(await t.item(item.externalId)).toMatchObject({ state: "checking", pendingSince: t.clock.t });
    expect(await t.alarmAt()).toBe(t.clock.t + COALESCE_MS);

    t.advance(COALESCE_MS);
    await t.alarm();
    expect(t.calls.triage).toBe(1);
    expect(t.calls.readiness).toBe(1);
    // Found ready again after the recheck, it is queued and built.
    expect((await t.item(item.externalId))?.state).toBe("building");
    expect(t.adapter.posted.map((p) => p.body)).toEqual(["Queued (quick path): Gift wrap at checkout."]);
  });

  test.each([
    ["failed", "pick_up"],
    ["failed", "recheck"],
    ["stopped", "pick_up"],
    ["pr_open", "recheck"],
  ] as const)("mention with %s on a %s item replies that Retry is on the item page, and wakes nothing", async (state, intent) => {
    const t = await setup();
    const item = await t.existing(state, { path: "full" });
    t.script.intents.push(intent);

    await t.send(t.mention(item.externalId, `@phil ${intent}`));

    expect(t.adapter.posted.map((p) => p.body)).toEqual([retryComment(item)]);
    expect(retryComment(item)).toMatch(/use Retry on the item's page in Phil\.$/);
    expect(await t.item(item.externalId)).toMatchObject({ state, pendingSince: null });
    expect(await t.alarmAt()).toBeNull();
  });

  test("an untrusted recheck on a ready item does nothing", async () => {
    const t = await setup();
    const item = await t.existing("ready", { path: "full" });
    await t.send(t.mention(item.externalId, "@phil recheck", { actor: { id: "mallory", isBot: false, isPhil: false, trusted: false } }));
    expect(t.calls.classify).toEqual([]);
    expect(await t.item(item.externalId)).toMatchObject({ state: "ready", pendingSince: null });
  });

  test("mention with recheck on a waiting item schedules a coalesced pass", async () => {
    const t = await setup();
    const item = await t.existing("waiting");
    t.script.intents.push("recheck");

    await t.send(t.mention(item.externalId, "@phil I answered, please check again"));

    expect(t.adapter.posted).toEqual([]);
    expect((await t.item(item.externalId))?.pendingSince).toBe(t.clock.t);
  });

  test("mention with pick_up on an unknown ticket creates the item and schedules triage", async () => {
    const t = await setup();
    t.script.intents.push("pick_up");

    await t.send(t.mention("301", "@phil can you take this?"));

    const item = (await t.item("301")) as Item;
    expect(item).toMatchObject({ state: "checking", pendingSince: t.clock.t });
    expect(await t.kinds(item.id)).toContain("entered");
    expect(t.adapter.posted).toEqual([]);

    t.advance(COALESCE_MS);
    await t.alarm();
    expect((await t.item("301"))?.state).toBe("building");
  });

  test("mention with status on an unknown ticket replies without creating an item", async () => {
    const t = await setup();
    t.script.intents.push("status");

    await t.send(t.mention("311", "@phil status"));

    expect(await t.item("311")).toBeNull();
    expect(t.adapter.posted.map((p) => [p.externalId, p.body])).toEqual([["311", untrackedComment()]]);
  });

  test("a mention the Ledger couldn't check is kept and classified again later, with backoff", async () => {
    const t = await setup();
    const unavailable = () => new FactoryBudgetUnavailableError(new Error("Ledger unreachable"));
    t.script.intents.push(unavailable(), unavailable(), "status");
    const mentionEvents = () => db.all<{ kind: string }>("SELECT kind FROM item_events WHERE item_id IS NULL AND json_extract(detail_json, '$.ticket') = '312'", []);

    await t.send(t.mention("312", "@phil status"));
    expect(t.adapter.posted).toEqual([]);
    expect((await mentionEvents()).map((e) => e.kind)).not.toContain("mention_failed");
    expect(await t.alarmAt()).toBe(t.clock.t + 2 * MINUTE);

    // Still unavailable: kept, and tried again after a longer wait.
    t.advance(2 * MINUTE);
    await t.alarm();
    expect(t.adapter.posted).toEqual([]);
    expect(await t.alarmAt()).toBe(t.clock.t + 4 * MINUTE);

    t.advance(4 * MINUTE);
    await t.alarm();
    expect(t.calls.classify).toEqual(["@phil status", "@phil status", "@phil status"]);
    expect(t.adapter.posted.map((p) => [p.externalId, p.body])).toEqual([["312", untrackedComment()]]);
    expect((await mentionEvents()).map((e) => e.kind)).not.toContain("mention_failed");
    expect(await t.alarmAt()).toBeNull();
  });

  test("a mention the Ledger still can't check a day later is given up as mention_failed", async () => {
    const t = await setup();
    const unavailable = () => new FactoryBudgetUnavailableError(new Error("Ledger unreachable"));
    t.script.intents.push(unavailable(), unavailable());
    const item = await t.existing("waiting");

    await t.send(t.mention(item.externalId, "@phil status"));
    t.advance(24 * 3600_000);
    await t.alarm();

    expect((await listEvents(db, item.id)).at(-1)).toMatchObject({ kind: "mention_failed" });
    expect(t.adapter.posted).toEqual([]);
    expect(await runInDurableObject(t.stub, async (_a: ProjectAgent, state) => (await state.storage.list({ prefix: "mentionRetry:" })).size)).toBe(0);
  });

  test("a mention on a dropped item revives it without classifying", async () => {
    const t = await setup();
    const item = await t.existing("dropped");

    await t.send(t.mention(item.externalId, "@phil status"));

    expect(t.calls.classify).toEqual([]);
    expect(await t.item(item.externalId)).toMatchObject({ state: "checking", pendingSince: t.clock.t });
    expect(await t.kinds(item.id)).toEqual(["revived"]);
  });

  test("a triage error is recorded and the item retried later, without stopping other items", async () => {
    const t = await setup();
    const failing = await t.existing("checking", { pendingSince: t.clock.t });
    const fine = await t.existing("checking", { pendingSince: t.clock.t });
    const getTicket = t.adapter.getTicket.bind(t.adapter);
    t.adapter.getTicket = async (externalId) => {
      if (externalId === failing.externalId) throw new Error("GitHub get issue failed: 502");
      return getTicket(externalId);
    };
    await t.send(t.comment(fine.externalId, "One more detail."));

    t.advance(COALESCE_MS);
    await t.alarm();

    expect((await t.item(fine.externalId))?.state).toBe("building");
    const errored = (await t.item(failing.externalId)) as Item;
    expect(errored).toMatchObject({ state: "checking", pendingSince: t.clock.t });
    const error = (await listEvents(db, failing.id)).find((e) => e.kind === "triage_error");
    expect(error?.detail).toEqual({ error: "GitHub get issue failed: 502" });

    // The retry runs once the failure clears.
    t.adapter.getTicket = getTicket;
    t.advance(COALESCE_MS);
    await t.alarm();
    // Ready, queued behind the other item's build.
    expect(await t.item(failing.externalId)).toMatchObject({ state: "ready", buildQueuedAt: t.clock.t });
  });
});

describe("ProjectAgent: unsent chat uploads", { timeout: 30_000 }, () => {
  const HOUR = 3_600_000;
  const upload = async (t: Awaited<ReturnType<typeof setup>>) => {
    const id = crypto.randomUUID();
    const r2Key = `${t.project.id}/${id}`;
    await env.ATTACHMENTS.put(r2Key, "data");
    await insertAttachment(db, { id, projectId: t.project.id, name: "a.txt", kind: "text", mime: "text/plain", size: 4, lines: 1, r2Key, createdAt: t.clock.t });
    return { id, r2Key };
  };

  test("an upload arms the alarm for 25 hours out, and the alarm then deletes the file and its record", async () => {
    const t = await setup();
    const { id, r2Key } = await upload(t);
    expect(await t.alarmAt()).toBeNull();

    await t.stub.armAttachmentSweep(t.project.id);
    expect(await t.alarmAt()).toBe(t.clock.t + 25 * HOUR);

    // Not yet a day old: the alarm early would keep it. At 25 hours it is stale.
    t.advance(25 * HOUR);
    await t.alarm();
    expect(await getAttachment(db, id)).toBeNull();
    expect(await env.ATTACHMENTS.get(r2Key)).toBeNull();
    // Nothing is left to wake for.
    expect(await t.alarmAt()).toBeNull();
  });

  test("an alarm that is already due earlier is kept, not pushed out", async () => {
    const t = await setup();
    await t.send(t.event("labeled", "301", { label: "phil" }));
    const earlier = await t.alarmAt();
    expect(earlier).toBe(t.clock.t + COALESCE_MS);

    await upload(t);
    await t.stub.armAttachmentSweep(t.project.id);
    expect(await t.alarmAt()).toBe(earlier);

    // That alarm fires, and the sweep's own time is armed again, since the file is not stale yet.
    t.advance(COALESCE_MS);
    await t.alarm();
    expect(await t.alarmAt()).toBe(t.clock.t - COALESCE_MS + 25 * HOUR);
  });

  test("a file that has been sent is left alone, and arms nothing", async () => {
    const t = await setup();
    const { id } = await upload(t);
    await db.run("UPDATE chat_attachments SET sent_at = ? WHERE id = ?", [t.clock.t, id]);
    await t.stub.armAttachmentSweep(t.project.id);
    expect(await t.alarmAt()).toBeNull();
  });
});

const MINUTE = 60_000;
const stranger ={ id: "drive-by", isBot: false, isPhil: false, trusted: false };

describe("ProjectAgent: trusted actors", { timeout: 30_000 }, () => {
  test("an untrusted comment or edit doesn't wake a waiting item", async () => {
    const t = await setup();
    const item = await t.existing("waiting");

    await t.send(t.comment(item.externalId, "Any update?", { actor: stranger }));
    await t.send(t.event("edited", item.externalId, { actor: stranger }));

    expect((await t.item(item.externalId))?.pendingSince).toBeNull();
    expect(await t.alarm()).toBe(false);
  });

  test("an untrusted mention appends untrusted_mention with no reply and no model call", async () => {
    const t = await setup();
    const waiting = await t.existing("waiting");
    const dropped = await t.existing("dropped");

    await t.send(t.mention(waiting.externalId, "@phil pick this up", { actor: stranger }));
    await t.send(t.mention(dropped.externalId, "@phil pick this up", { actor: stranger }));
    await t.send(t.mention("401", "@phil pick this up", { actor: stranger }));

    expect(t.calls.classify).toEqual([]);
    expect(t.adapter.posted).toEqual([]);
    expect(await t.item("401")).toBeNull();
    expect((await t.item(dropped.externalId))?.state).toBe("dropped");
    expect((await t.item(waiting.externalId))?.pendingSince).toBeNull();
    expect((await listEvents(db, waiting.id)).map((e) => [e.kind, e.detail])).toEqual([["untrusted_mention", { actorId: "drive-by" }]]);
    expect(await t.kinds(dropped.id)).toEqual(["untrusted_mention"]);
  });

  test("a mention on a dropped item without the phil label replies with its status; on a closed ticket it does nothing", async () => {
    const t = await setup();
    const unlabelled = await t.existing("dropped");
    t.adapter.ticket(unlabelled.externalId, { labels: [] });
    const closed = await t.existing("dropped");
    t.adapter.ticket(closed.externalId, { state: "closed" });

    await t.send(t.mention(unlabelled.externalId, "@phil pick this up"));
    await t.send(t.mention(closed.externalId, "@phil pick this up"));

    expect(t.calls.classify).toEqual([]);
    expect((await t.item(unlabelled.externalId))?.state).toBe("dropped");
    expect((await t.item(closed.externalId))?.state).toBe("dropped");
    expect(t.adapter.posted.map((p) => [p.externalId, p.body])).toEqual([[unlabelled.externalId, statusComment(unlabelled)]]);
  });
});

describe("ProjectAgent: untrusted issue events", { timeout: 30_000 }, () => {
  test("an untrusted author reopening their own labelled issue doesn't revive it; a maintainer reopening it does", async () => {
    const t = await setup();
    const item = await t.existing("dropped");

    await t.send(t.event("reopened", item.externalId, { actor: stranger }));
    expect((await t.item(item.externalId))?.state).toBe("dropped");
    expect(t.adapter.getCalls).toBe(0);
    expect((await listEvents(db, item.id)).map((e) => [e.kind, e.detail])).toEqual([
      ["untrusted_event", { kind: "reopened", actorId: "drive-by" }],
    ]);

    await t.send(t.event("reopened", item.externalId));
    expect(await t.item(item.externalId)).toMatchObject({ state: "checking", pendingSince: t.clock.t });
  });

  test("untrusted labeled and edited events are recorded but create, revive and wake nothing", async () => {
    const t = await setup();
    const dropped = await t.existing("dropped");
    const waiting = await t.existing("waiting");

    await t.send(t.event("labeled", "501", { label: "phil", actor: stranger }));
    await t.send(t.event("labeled", dropped.externalId, { label: "phil", actor: stranger }));
    await t.send(t.event("edited", waiting.externalId, { actor: stranger }));

    expect(await t.item("501")).toBeNull();
    expect((await t.item(dropped.externalId))?.state).toBe("dropped");
    expect((await t.item(waiting.externalId))?.pendingSince).toBeNull();
    expect(await t.kinds(dropped.id)).toEqual(["untrusted_event"]);
    expect((await listEvents(db, waiting.id)).map((e) => e.detail)).toEqual([{ kind: "edited", actorId: "drive-by" }]);
  });

  test("untrusted closed and unlabeled still drop the item", async () => {
    const t = await setup();
    const closed = await t.existing("ready");
    const unlabeled = await t.existing("waiting");

    await t.send(t.event("closed", closed.externalId, { actor: stranger }));
    await t.send(t.event("unlabeled", unlabeled.externalId, { label: "phil", actor: stranger }));

    expect((await t.item(closed.externalId))?.state).toBe("dropped");
    expect((await t.item(unlabeled.externalId))?.state).toBe("dropped");
  });
});

describe("ProjectAgent: triage retries", { timeout: 30_000 }, () => {
  test("triage errors back off 2, 4, 8, 16 and 32 minutes, then park the item", async () => {
    const t = await setup();
    const item = await t.existing("checking", { pendingSince: t.clock.t - COALESCE_MS });
    t.adapter.failGet = new Error("GitHub get issue failed: 502");
    const errors = async () => (await t.kinds(item.id)).filter((k) => k === "triage_error").length;

    // The first attempt is due now.
    await t.send(t.comment(item.externalId, "Bump."));
    t.advance(COALESCE_MS);
    for (const [n, delay] of [2, 4, 8, 16, 32].map((m, i) => [i + 1, m * MINUTE] as const)) {
      await t.alarm();
      expect(await errors()).toBe(n);
      // The next attempt is due `delay` after this failure, and not before.
      expect(await t.alarmAt()).toBe(t.clock.t + delay);
      t.advance(delay - 1);
      await t.alarm();
      expect(await errors()).toBe(n);
      t.advance(1);
    }

    // The fifth retry fails too: the item is parked.
    await t.alarm();
    expect(await errors()).toBe(6);
    expect((await t.kinds(item.id)).at(-1)).toBe("triage_parked");
    expect(await t.item(item.externalId)).toMatchObject({ state: "checking", pendingSince: null });
    expect(await t.alarmAt()).toBeNull();

    // A parked item isn't woken by comments.
    await t.send(t.comment(item.externalId, "Still broken?"));
    expect((await t.item(item.externalId))?.pendingSince).toBeNull();
  });

  test("readiness errors after a successful triage still back off and park", async () => {
    const t = await setup();
    const item = await t.existing("checking");
    // Triage succeeds every pass (appending `triaged`); readiness fails with a provider error.
    for (let i = 0; i < 6; i++) t.script.readiness.push(new Error("OpenRouter 429: rate limited"));
    const errors = async () => (await t.kinds(item.id)).filter((k) => k === "triage_error").length;

    await t.send(t.comment(item.externalId, "Bump."));
    t.advance(COALESCE_MS);
    for (const [n, delay] of [2, 4, 8, 16, 32].map((m, i) => [i + 1, m * MINUTE] as const)) {
      await t.alarm();
      expect(await errors()).toBe(n);
      expect(await t.alarmAt()).toBe(t.clock.t + delay);
      t.advance(delay);
    }

    await t.alarm();
    expect(t.calls.triage).toBe(6);
    expect((await t.kinds(item.id)).at(-1)).toBe("triage_parked");
    expect((await t.item(item.externalId))?.pendingSince).toBeNull();
    expect(await t.alarmAt()).toBeNull();
  });

  test("triage refused by the factory budget records budget_wait and neither backs off nor parks", async () => {
    const t = await setup();
    const item = await t.existing("checking");
    t.script.triage.push(new FactoryBudgetError(WEEK_REFUSAL));

    await t.send(t.comment(item.externalId, "Bump."));
    t.advance(COALESCE_MS);
    await t.alarm();

    const events = await listEvents(db, item.id);
    expect(events.map((e) => e.kind)).not.toContain("triage_error");
    expect(events.map((e) => e.kind)).not.toContain("triage_parked");
    const wait = events.at(-1);
    expect(wait?.kind).toBe("budget_wait");
    expect(wait?.detail).toEqual({ ...WEEK_REFUSAL, text: "Waiting for budget: this week's $5.00 limit is nearly used (resets Monday)." });
    // Not pending: the Ledger's release wakes it, not a backoff alarm.
    expect(await t.item(item.externalId)).toMatchObject({ state: "checking", pendingSince: null });
    expect(await t.alarmAt()).toBeNull();
    const stored = await runInDurableObject(t.stub, (_agent: ProjectAgent, state) => state.storage.get(`budgetWait:${item.id}`));
    expect(stored).toBeDefined();
  });

  test("an unreachable Ledger during triage is an ordinary triage error that backs off", async () => {
    const t = await setup();
    const item = await t.existing("checking");
    t.script.triage.push(new FactoryBudgetUnavailableError(new Error("Network connection lost.")));

    await t.send(t.comment(item.externalId, "Bump."));
    t.advance(COALESCE_MS);
    await t.alarm();

    expect((await t.kinds(item.id)).at(-1)).toBe("triage_error");
    expect(await t.alarmAt()).toBe(t.clock.t + 2 * MINUTE);
    const stored = await runInDurableObject(t.stub, (_agent: ProjectAgent, state) => state.storage.get(`budgetWait:${item.id}`));
    expect(stored).toBeUndefined();
  });

  test("a pick_up or recheck mention un-parks a parked item and resets the count", async () => {
    const t = await setup();
    const item = await t.existing("checking");
    for (let i = 0; i < 6; i++) await appendEvent(db, item.id, "triage_error", { error: "boom" });
    await appendEvent(db, item.id, "triage_parked", {});
    t.script.intents.push("recheck");

    await t.send(t.mention(item.externalId, "@phil try again"));

    expect(await t.item(item.externalId)).toMatchObject({ pendingSince: t.clock.t });
    expect((await t.kinds(item.id)).at(-1)).toBe("unparked");

    // The count starts again: one more failure backs off 2 minutes instead of parking.
    t.adapter.failGet = new Error("GitHub get issue failed: 502");
    t.advance(COALESCE_MS);
    await t.alarm();
    expect((await t.kinds(item.id)).at(-1)).toBe("triage_error");
    expect(await t.alarmAt()).toBe(t.clock.t + 2 * MINUTE);

    t.adapter.failGet = null;
    t.advance(2 * MINUTE);
    await t.alarm();
    expect((await t.item(item.externalId))?.state).toBe("building");
  });

  test("a failed post is retried with backoff at the next alarm, then the item is ready", async () => {
    const t = await setup();
    await t.send(t.event("labeled", "801", { label: "phil" }));
    const item = (await t.item("801")) as Item;
    t.adapter.failPost = new Error("GitHub post comment failed: 502");

    // The pass judges the ticket ready, but the queued comment can't be posted.
    t.advance(COALESCE_MS);
    await t.alarm();
    expect(await t.kinds(item.id)).toEqual(["entered", "triaged", "checked", "post_failed", "triage_error"]);
    expect(await t.item("801")).toMatchObject({ state: "checking" });
    expect((await t.item("801"))?.pendingSince).not.toBeNull();
    expect(await t.alarmAt()).toBe(t.clock.t + 2 * MINUTE);

    // Not before the backoff.
    t.advance(2 * MINUTE - 1);
    await t.alarm();
    expect(t.calls.triage).toBe(1);

    // The ticket system is back: the retry posts and the item is ready.
    t.adapter.failPost = null;
    t.advance(1);
    await t.alarm();
    expect(t.calls.triage).toBe(2);
    expect(await t.item("801")).toMatchObject({ state: "building", pendingSince: null });
    expect(t.adapter.posted.map((p) => p.body)).toEqual(["Queued (quick path): Gift wrap at checkout."]);
    expect(await t.alarmAt()).toBeNull();
  });

  test("a post that keeps failing parks the item after the retry cap, and it needs attention", async () => {
    const t = await setup();
    const item = await t.existing("checking");
    t.adapter.failPost = new Error("GitHub post comment failed: 502");
    await t.send(t.comment(item.externalId, "Bump."));
    t.advance(COALESCE_MS);
    for (const delay of [2, 4, 8, 16, 32].map((m) => m * MINUTE)) {
      await t.alarm();
      t.advance(delay);
    }
    await t.alarm();
    const kinds = await t.kinds(item.id);
    expect(kinds.filter((k) => k === "post_failed")).toHaveLength(6);
    expect(kinds.at(-1)).toBe("triage_parked");
    const parked = (await t.item(item.externalId)) as Item;
    expect(parked).toMatchObject({ state: "checking", pendingSince: null });
    expect(await itemAttention(db, parked)).toBe("parked");

    // `@phil status` says so, with how to try again.
    t.adapter.failPost = null;
    t.script.intents.push("status");
    await t.send(t.mention(item.externalId, "@phil status?"));
    expect(t.adapter.posted.map((p) => p.body)).toEqual(["I couldn't finish checking this. Say `@phil recheck` to try again."]);
  });

  test("an item whose last pass was check_failed needs attention until a pass finishes", async () => {
    const t = await setup();
    t.script.readiness.push(new JudgeError("readiness: invalid structured output after 2 attempts", "readiness"));
    await t.send(t.event("labeled", "811", { label: "phil" }));
    const pending = (await t.item("811")) as Item;
    // Scheduled, not yet run: nothing to flag.
    expect(await itemAttention(db, pending)).toBeNull();

    t.advance(COALESCE_MS);
    await t.alarm();
    const failed = (await t.item("811")) as Item;
    expect(failed).toMatchObject({ state: "checking", pendingSince: null });
    expect(await itemAttention(db, failed)).toBe("check_failed");
    // No automatic retry, to protect spend.
    expect(await t.alarmAt()).toBeNull();

    t.script.intents.push("status");
    await t.send(t.mention("811", "@phil status?"));
    expect(t.adapter.posted.map((p) => p.body)).toEqual([statusComment(failed, "check_failed")]);
    expect(statusComment(failed, "check_failed")).toBe("I couldn't finish checking this. Say `@phil recheck` to try again.");

    // A recheck runs a pass that finishes: the flag clears.
    t.script.intents.push("recheck");
    await t.send(t.mention("811", "@phil recheck"));
    expect(await itemAttention(db, (await t.item("811")) as Item)).toBeNull();
    t.advance(COALESCE_MS);
    await t.alarm();
    const done = (await t.item("811")) as Item;
    expect(done.state).toBe("building");
    expect(await itemAttention(db, done)).toBeNull();
  });

  test("statusComment without attention is unchanged for a checking item", () => {
    const checking = { state: "checking", openQuestions: [], path: null } as unknown as Item;
    expect(statusComment(checking)).toBe("I'm checking this ticket now.");
    expect(statusComment(checking, null)).toBe("I'm checking this ticket now.");
    expect(statusComment(checking, "parked")).toBe("I couldn't finish checking this. Say `@phil recheck` to try again.");
  });

  test("a failure in the error bookkeeping keeps the item pending and the alarm armed", async () => {
    const t = await setup();
    const failing = await t.existing("checking", { pendingSince: t.clock.t });
    const fine = await t.existing("checking", { pendingSince: t.clock.t });
    const getTicket = t.adapter.getTicket.bind(t.adapter);
    t.adapter.getTicket = async (externalId) => {
      if (externalId === failing.externalId) throw new Error("GitHub get issue failed: 502");
      return getTicket(externalId);
    };
    t.faults.triageErrorWrite = true;
    await t.send(t.comment(fine.externalId, "One more detail."));
    const pendingBefore = (await t.item(failing.externalId))?.pendingSince;

    t.advance(COALESCE_MS);
    await t.alarm();

    // The other item still ran, and the failing one is still pending with the alarm armed for it.
    expect((await t.item(fine.externalId))?.state).toBe("building");
    expect((await t.item(failing.externalId))?.pendingSince).toBe(pendingBefore);
    expect(await t.alarmAt()).toBe(t.clock.t + COALESCE_MS);

    t.faults.triageErrorWrite = false;
    t.adapter.getTicket = getTicket;
    t.advance(COALESCE_MS);
    await t.alarm();
    // Ready, queued behind the other item's build.
    expect((await t.item(failing.externalId))?.state).toBe("ready");
  });
});

describe("ProjectAgent: the build slot", { timeout: 30_000 }, () => {
  test("item reaching ready after triage starts a build when slot free", async () => {
    const t = await setup();
    const item = await t.triage("501");

    const [run] = await t.runsOf(item.id);
    expect(run).toMatchObject({ attempt: 1, status: "running", branch: "phil/501", budgetUsd: 5 });
    expect(item).toMatchObject({ state: "building", buildQueuedAt: null });
    expect(t.runs.calls).toEqual([{ runId: run.id, call: "start", args: [run.id] }]);
  });

  test("second ready item waits until runFinished", async () => {
    const t = await setup();
    const first = await t.triage("511");
    const second = await t.triage("512");

    expect(second).toMatchObject({ state: "ready", buildQueuedAt: t.clock.t });
    expect(await t.runsOf(second.id)).toEqual([]);
    // A pump while the first builds changes nothing.
    await t.stub.pumpBuilds(t.project.id);
    expect(t.runs.of("start")).toHaveLength(1);

    const [run] = await t.runsOf(first.id);
    await updateRun(db, run.id, { status: "pr_open" });
    await t.stub.runFinished(t.project.id);

    const [next] = await t.runsOf(second.id);
    expect(next).toMatchObject({ attempt: 1, status: "running" });
    expect(t.runs.of("start").map((c) => c.runId)).toEqual([run.id, next.id]);
    expect((await t.item(second.externalId))?.state).toBe("building");
  });

  test("already-ready item does not auto-start; requestBuild starts it", async () => {
    const t = await setup();
    const item = await t.existing("ready", { path: "quick" });
    const waiting = await t.existing("waiting");

    await t.stub.pumpBuilds(t.project.id);
    expect(t.runs.calls).toEqual([]);

    expect(await t.stub.requestBuild(t.project.id, waiting.id)).toMatchObject({ ok: false, status: 409 });
    expect(await t.stub.requestBuild(t.project.id, crypto.randomUUID())).toMatchObject({ ok: false, status: 404 });
    expect(await t.stub.requestBuild(t.project.id, item.id)).toEqual({ ok: true });

    const [run] = await t.runsOf(item.id);
    expect(run.status).toBe("running");
    expect(await t.item(item.externalId)).toMatchObject({ state: "building", buildQueuedAt: null });
    expect(await t.runsOf(waiting.id)).toEqual([]);
  });

  test("needs_you run frees slot; answered run resumes before new items", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    const b = await t.existing("ready");
    const c = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    await t.stub.requestBuild(pid, b.id);
    const [runA] = await t.runsOf(a.id);
    expect(await t.runsOf(b.id)).toEqual([]);

    // A asks a question: its run pauses and gives up the slot, and B starts.
    await updateRun(db, runA.id, { status: "needs_you", question: "Which page?", questionKind: "ask" });
    await t.stub.runFinished(pid);
    const [runB] = await t.runsOf(b.id);
    expect(runB.status).toBe("running");

    // C is queued, then A is answered while B still builds.
    t.advance(1);
    await t.stub.requestBuild(pid, c.id);
    expect(await t.stub.answerRun(pid, a.id, "The cart page")).toEqual({ ok: true });
    expect(t.runs.of("answer").map((call) => call.args)).toEqual([["The cart page"]]);
    expect((await getRun(db, runA.id))?.status).toBe("queued");
    expect(t.runs.of("start")).toHaveLength(2);

    // B ends: A resumes ahead of C.
    await updateRun(db, runB.id, { status: "pr_open" });
    await t.stub.runFinished(pid);
    expect(t.runs.of("start").map((call) => call.runId)).toEqual([runA.id, runB.id, runA.id]);
    expect((await getRun(db, runA.id))?.status).toBe("running");
    expect(await t.runsOf(c.id)).toEqual([]);

    expect(await t.stub.answerRun(pid, a.id, "again")).toEqual({ ok: false, status: 409, error: "This run isn't waiting for an answer" });
  });

  test("ticket closed mid-build stops run without push and drops item; next item starts", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    const b = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    await t.stub.requestBuild(pid, b.id);
    const [runA] = await t.runsOf(a.id);

    await t.send(t.event("closed", a.externalId));

    expect(t.runs.of("stop")).toEqual([{ runId: runA.id, call: "stop", args: ["closed"] }]);
    expect(await t.item(a.externalId)).toMatchObject({ state: "dropped", buildQueuedAt: null });
    expect((await listEvents(db, a.id)).find((e) => e.kind === "dropped")).toMatchObject({ detail: { reason: "closed" } });
    expect(await t.runsOf(b.id)).toEqual([]);

    // The stopped run finishes up and frees the slot.
    await t.stub.runFinished(pid);
    const [runB] = await t.runsOf(b.id);
    expect(runB.status).toBe("running");
  });

  test("unlabelled mid-build stops the run with that reason; after pr_open, closing only drops the item", async () => {
    const t = await setup();
    const a = await t.existing("ready");
    await t.stub.requestBuild(t.project.id, a.id);
    const [runA] = await t.runsOf(a.id);

    await t.send(t.event("unlabeled", a.externalId, { label: "phil" }));
    expect(t.runs.of("stop")).toEqual([{ runId: runA.id, call: "stop", args: ["unlabeled"] }]);
    expect((await t.item(a.externalId))?.state).toBe("dropped");

    const done = await t.existing("pr_open");
    const run = await createRun(db, done, { attempt: 1, budgetUsd: 5, branch: "phil/x" });
    await updateRun(db, run.id, { status: "pr_open", prNumber: 9 });
    await t.send(t.event("closed", done.externalId));
    expect((await t.item(done.externalId))?.state).toBe("dropped");
    expect(t.runs.of("stop")).toHaveLength(1);
    expect((await getRun(db, run.id))?.status).toBe("pr_open");
  });

  test("ticket edit mid-build becomes a ticket nudge", async () => {
    const t = await setup();
    const a = await t.existing("ready");
    await t.stub.requestBuild(t.project.id, a.id);
    t.adapter.ticket(a.externalId, { title: "Gift wrap", body: "Also on the cart page." });

    await t.send(t.event("edited", a.externalId));
    await t.send(t.comment(a.externalId, "Use the existing button style."));
    // Phil's own comment and a bot's are no nudges.
    await appendEvent(db, a.id, "comment_posted", { commentId: "phil-own" });
    await t.send(t.comment(a.externalId, "Started building.", { commentId: "phil-own" }));
    await t.send(t.comment(a.externalId, "CI passed.", { actor: { id: "ci-bot", isBot: true, isPhil: false, trusted: true } }));
    // @phil recheck during a build is a nudge too; readiness isn't run again.
    t.script.intents.push("recheck");
    await t.send(t.mention(a.externalId, "@phil recheck, the scope grew"));

    expect(t.runs.of("nudge").map((c) => c.args)).toEqual([
      ["Ticket edited. New title: Gift wrap\n\nAlso on the cart page.", "ticket"],
      ["Use the existing button style.", "ticket"],
      ["@phil recheck, the scope grew", "ticket"],
    ]);
    expect(t.calls.readiness).toBe(0);
    expect(await t.item(a.externalId)).toMatchObject({ state: "building", pendingSince: null });
    expect(await t.alarmAt()).toBeNull();

    // Ticket text is untrusted: a long comment is cut short; a long description is cut with a marker.
    await t.send(t.comment(a.externalId, "x".repeat(2000)));
    expect((t.runs.of("nudge").at(-1)?.args[0] as string).length).toBe(500);
    t.adapter.ticket(a.externalId, { body: "y".repeat(2000) });
    await t.send(t.event("edited", a.externalId));
    expect(t.runs.of("nudge").at(-1)?.args[0]).toBe(`Ticket edited. New title: Gift wrap\n\n${"y".repeat(450)}\n[description truncated]`);
    // A comment with no text sends nothing.
    const count = t.runs.of("nudge").length;
    await t.send(t.comment(a.externalId, ""));
    expect(t.runs.of("nudge")).toHaveLength(count);
  });

  test("retry after pushed branch uses phil/hha-1-2 and carries the note", async () => {
    const t = await setup();
    const pid = t.project.id;
    const make = async (key: string, state: Item["state"], pushed: boolean) => {
      const { item } = await upsertItem(db, pid, { kind: "github", externalId: key, externalKey: key, externalUrl: `https://tickets.test/${key}`, title: "Gift wrap" });
      await setItem(db, item.id, { state });
      const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: `phil/${key.toLowerCase()}` });
      await updateRun(db, run.id, { status: state === "failed" ? "failed" : "stopped", branchPushed: pushed });
      return item;
    };
    const pushed = await make("HHA-1", "failed", true);
    const unpushed = await make("HHA-2", "stopped", false);

    expect(await t.stub.retryBuild(pid, pushed.id, "Use the cart page")).toEqual({ ok: true });

    const [, second] = await t.runsOf(pushed.id);
    expect(second).toMatchObject({ attempt: 2, branch: "phil/hha-1-2", status: "running" });
    expect(t.runs.calls.map((c) => [c.runId, c.call, c.args])).toEqual([
      [second.id, "start", [second.id]],
      [second.id, "nudge", ["Use the cart page", "user"]],
    ]);
    expect(await t.kinds(pushed.id)).toContain("retry_requested");
    // A building item isn't retried.
    expect(await t.stub.retryBuild(pid, pushed.id, null)).toMatchObject({ ok: false, status: 409 });

    // No earlier attempt pushed: the plain branch, and no nudge without a note.
    await updateRun(db, second.id, { status: "failed" });
    expect(await t.stub.retryBuild(pid, unpushed.id, null)).toEqual({ ok: true });
    const [, again] = await t.runsOf(unpushed.id);
    expect(again).toMatchObject({ attempt: 2, branch: "phil/hha-2", status: "running" });
    expect(t.runs.of("nudge")).toHaveLength(1);
  });

  test("Retry enqueues Retrying. and phil-failed removal with the item's move to ready", async () => {
    const t = await setup();
    const pid = t.project.id;
    const item = await t.existing("failed");
    const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: `phil/${item.externalId}` });
    await updateRun(db, run.id, { status: "failed" });
    const queued = () =>
      db.all<{ idempotency_key: string; kind: string; payload_json: string }>(
        "SELECT idempotency_key, kind, payload_json FROM ticket_updates WHERE item_id = ? ORDER BY seq",
        [item.id],
      );

    // Refused: nothing is queued.
    await t.stub.retryBuild(pid, (await t.existing("building")).id, null);
    expect(await queued()).toEqual([]);

    expect(await t.stub.retryBuild(pid, item.id, null)).toEqual({ ok: true });

    const retryKey = (suffix: string) => expect.stringMatching(new RegExp(`^item:${item.id}:retry:[^:]+:${suffix}$`));
    expect((await queued()).map((r) => [r.idempotency_key, r.kind, JSON.parse(r.payload_json)])).toEqual([
      [retryKey("unlabel"), "remove_label", { label: "phil-failed" }],
      [retryKey("comment"), "comment", { body: "Retrying." }],
    ]);
    expect((await t.runsOf(item.id)).map((r) => r.attempt)).toEqual([1, 2]);
  });

  test("each Retry is keyed on its own, even when the attempt it queued never started", async () => {
    const t = await setup();
    const pid = t.project.id;
    // Another build holds the slot, so the retried attempt waits in the queue.
    const busy = await t.existing("ready");
    await t.stub.requestBuild(pid, busy.id);
    const item = await t.existing("failed");
    const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: `phil/${item.externalId}` });
    await updateRun(db, run.id, { status: "failed" });

    expect(await t.stub.retryBuild(pid, item.id, null)).toEqual({ ok: true });
    expect(await t.stub.stopWork(pid, item.id, KEEP_STOP)).toEqual({ ok: true });
    expect(await t.stub.retryBuild(pid, item.id, null)).toEqual({ ok: true });

    const comments = await db.all<{ idempotency_key: string }>(
      "SELECT idempotency_key FROM ticket_updates WHERE item_id = ? AND kind = 'comment' AND payload_json LIKE '%Retrying.%' ORDER BY seq",
      [item.id],
    );
    expect(comments).toHaveLength(2);
    expect(new Set(comments.map((c) => c.idempotency_key)).size).toBe(2);
    expect(await t.runsOf(item.id)).toHaveLength(1);
  });

  test("retry on pr_open requires closed unmerged PR", async () => {
    const t = await setup();
    const pid = t.project.id;
    const item = await t.existing("pr_open");
    const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: `phil/${item.externalId}` });
    await updateRun(db, run.id, { status: "pr_open", prNumber: 7, branchPushed: true });

    expect(await t.stub.retryBuild(pid, item.id, null)).toMatchObject({ ok: false, status: 409 });
    t.gh.pr.state = "closed";
    t.gh.pr.merged = true;
    expect(await t.stub.retryBuild(pid, item.id, null)).toMatchObject({ ok: false, status: 409 });
    expect(await t.runsOf(item.id)).toHaveLength(1);

    t.gh.pr.merged = false;
    expect(await t.stub.retryBuild(pid, item.id, "Smaller, please")).toEqual({ ok: true });
    const [, second] = await t.runsOf(item.id);
    expect(second).toMatchObject({ attempt: 2, branch: `phil/${item.externalId}-2`, status: "running" });
  });

  test("a budget pause can be raised, or retried as a new attempt that replaces the paused run", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);
    const budgetPause = async () => {
      await updateRun(db, run.id, { status: "needs_you", question: "Budget reached ($5.00)", questionKind: "budget" });
      await t.stub.runFinished(pid);
    };

    await budgetPause();
    // An answer isn't what it waits for.
    expect(await t.stub.answerRun(pid, a.id, "go on")).toMatchObject({ ok: false, status: 409 });
    expect(await t.stub.raiseRunBudget(pid, a.id, 10)).toEqual({ ok: true });
    expect(await getRun(db, run.id)).toMatchObject({ status: "running", budgetUsd: 10 });
    expect(t.runs.of("start").map((c) => c.runId)).toEqual([run.id, run.id]);

    await budgetPause();
    expect(await t.stub.retryBuild(pid, a.id, null)).toEqual({ ok: true });
    expect(t.runs.of("stop")).toEqual([{ runId: run.id, call: "stop", args: ["retry"] }]);
    const [, second] = await t.runsOf(a.id);
    expect(second).toMatchObject({ attempt: 2, status: "running" });
  });

  test("nudgeRun and stopWork reach the item's live run; a stopped item refuses them", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);

    expect(await t.stub.nudgeRun(pid, a.id, "Use the Redis client")).toEqual({ ok: true });
    expect(t.runs.of("nudge").map((c) => c.args)).toEqual([["Use the Redis client", "user"]]);
    expect(await t.stub.stopWork(pid, a.id, KEEP_STOP)).toEqual({ ok: true });
    expect(t.runs.of("stop").map((c) => c.args)).toEqual([["user"]]);

    expect(await t.stub.nudgeRun(pid, a.id, "late")).toMatchObject({ ok: false, status: 409 });
    expect(await t.stub.stopWork(pid, a.id, KEEP_STOP)).toMatchObject({ ok: false, status: 409 });
  });

  test("pause holds the active run; resume releases and pumps", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    const b = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    await t.stub.requestBuild(pid, b.id);
    const [runA] = await t.runsOf(a.id);

    await t.stub.setPaused(pid, true);
    expect(t.runs.of("hold").map((c) => c.runId)).toEqual([runA.id]);

    // The hold takes effect at the round's end: the run is held and gives up the slot. Nothing starts.
    await updateRun(db, runA.id, { status: "held" });
    await t.stub.runFinished(pid);
    expect(await t.runsOf(b.id)).toEqual([]);

    await t.stub.setPaused(pid, false);
    expect(t.runs.of("release").map((c) => c.runId)).toEqual([runA.id]);
    expect(t.runs.of("start").map((c) => c.runId)).toEqual([runA.id, runA.id]);
    expect((await getRun(db, runA.id))?.status).toBe("running");
    expect(await t.runsOf(b.id)).toEqual([]);
  });

  test("a start that fails stops the pump there and retries it from the alarm, with backoff", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready", { buildQueuedAt: t.clock.t - 2 });
    const b = await t.existing("ready", { buildQueuedAt: t.clock.t - 1 });
    t.runs.faults.start = 2;

    await t.stub.pumpBuilds(pid);
    const [run] = await t.runsOf(a.id);
    expect(run.status).toBe("queued");
    // One failure: no more items are turned into runs this pump.
    expect(await t.runsOf(b.id)).toEqual([]);
    expect((await t.item(b.externalId))?.state).toBe("ready");
    expect(await t.alarmAt()).toBe(t.clock.t + 60_000);

    // The retry fails too: the next one waits twice as long.
    t.advance(60_000);
    await t.alarm();
    expect(await t.alarmAt()).toBe(t.clock.t + 120_000);
    expect(await t.runsOf(b.id)).toEqual([]);

    // Then it goes through: the same run starts, not a new one, and nothing is left scheduled.
    t.advance(120_000);
    await t.alarm();
    expect(t.runs.of("start").map((c) => c.runId)).toEqual([run.id, run.id, run.id]);
    expect(await t.runsOf(a.id)).toHaveLength(1);
    expect((await getRun(db, run.id))?.status).toBe("running");
    expect(await t.runsOf(b.id)).toEqual([]);
    expect(await t.alarmAt()).toBeNull();
  });

  test("a refusal is a 409, an unreachable run agent a 502; a failed pump after an answer doesn't fail it", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);

    expect(await t.stub.answerRun(pid, a.id, "x")).toEqual({ ok: false, status: 409, error: "This run isn't waiting for an answer" });
    t.runs.faults.answer = 1;
    expect(await t.stub.answerRun(pid, a.id, "x")).toMatchObject({ ok: false, status: 502 });

    await updateRun(db, run.id, { status: "needs_you", question: "Which page?", questionKind: "ask" });
    t.faults.projectRead = 1;
    expect(await t.stub.answerRun(pid, a.id, "The cart page")).toEqual({ ok: true });
    expect((await getRun(db, run.id))?.status).toBe("queued");
  });

  test("a retry note that can't be delivered is delivered on a later pump", async () => {
    const t = await setup();
    const pid = t.project.id;
    const item = await t.existing("failed");
    const first = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: "phil/x" });
    await updateRun(db, first.id, { status: "failed" });
    t.runs.faults.nudge = 1;

    expect(await t.stub.retryBuild(pid, item.id, "Use the cart page")).toEqual({ ok: true });
    const [, second] = await t.runsOf(item.id);
    expect(t.runs.of("nudge")).toHaveLength(1);

    await t.stub.pumpBuilds(pid);
    await t.stub.pumpBuilds(pid);
    expect(t.runs.of("nudge").map((c) => [c.runId, c.args])).toEqual([
      [second.id, ["Use the cart page", "user"]],
      [second.id, ["Use the cart page", "user"]],
    ]);
  });

  test("a retry while another build holds the slot: its note waits for the new attempt's start", async () => {
    const t = await setup();
    const pid = t.project.id;
    const busy = await t.existing("ready");
    await t.stub.requestBuild(pid, busy.id);
    const [busyRun] = await t.runsOf(busy.id);
    const item = await t.existing("failed");
    const first = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: "phil/x" });
    await updateRun(db, first.id, { status: "failed" });

    expect(await t.stub.retryBuild(pid, item.id, "Use the cart page")).toEqual({ ok: true });
    expect(await t.runsOf(item.id)).toHaveLength(1);
    // Pumps while the slot is still busy: the old attempt having ended doesn't lose the note.
    await t.stub.pumpBuilds(pid);
    expect(t.runs.of("nudge")).toEqual([]);

    await updateRun(db, busyRun.id, { status: "pr_open" });
    await t.stub.runFinished(pid);
    const [, second] = await t.runsOf(item.id);
    expect(second).toMatchObject({ attempt: 2, status: "running" });
    expect(t.runs.of("nudge").map((c) => [c.runId, c.args])).toEqual([[second.id, ["Use the cart page", "user"]]]);
    await t.stub.pumpBuilds(pid);
    expect(t.runs.of("nudge")).toHaveLength(1);
  });

  test("a stop that fails inside the pump ends the pump, and its retry stays armed", async () => {
    const t = await setup();
    const pid = t.project.id;
    const dropped = await t.existing("dropped");
    const run = await createRun(db, dropped, { attempt: 1, budgetUsd: 5, branch: "phil/x" });
    await updateRun(db, run.id, { status: "queued", startedAt: t.clock.t });
    const next = await t.existing("ready", { buildQueuedAt: t.clock.t });
    t.runs.faults.stop = 1;

    await t.stub.pumpBuilds(pid);

    expect(t.runs.of("stop")).toHaveLength(1);
    expect(await getRun(db, run.id)).toMatchObject({ status: "stopped", outcome: "The item was dropped" });
    // Nothing new starts beside a run whose stop hasn't reached it.
    expect(await t.runsOf(next.id)).toEqual([]);
    expect(await t.alarmAt()).toBe(t.clock.t + 60_000);

    t.advance(60_000);
    await t.alarm();
    expect(t.runs.of("stop")).toHaveLength(2);
    expect((await t.runsOf(next.id))[0]?.status).toBe("running");
  });

  test("a stop written to the database never overwrites an ending the run reached meanwhile", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);
    t.runs.faults.stop = 1;
    // The run opened its PR just as the project, unable to reach it, wrote the stop.
    t.faults.beforeRunStop = () => updateRun(db, run.id, { status: "pr_open", outcome: "PR #7 opened" });

    await t.send(t.event("closed", a.externalId));

    expect(await getRun(db, run.id)).toMatchObject({ status: "pr_open", outcome: "PR #7 opened" });
  });

  test("a user's Stop that loses the race to a PR never overwrites the PR's ending; the item is stopped as asked", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);
    t.runs.faults.stop = 1;
    t.faults.beforeRunStop = () => updateRun(db, run.id, { status: "pr_open", outcome: "PR #7 opened" });

    expect(await t.stub.stopWork(pid, a.id, KEEP_STOP)).toEqual({ ok: true });

    expect(await getRun(db, run.id)).toMatchObject({ status: "pr_open", outcome: "PR #7 opened" });
    // Stop applies to a pr_open item too (its PR is left alone), so losing the race changes nothing for the item.
    expect(await getItem(db, a.id)).toMatchObject({ state: "stopped" });
  });

  test("a stop that still can't reach its run after 3 retries says so in the run's feed, once", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);
    t.runs.faults.stop = 5;
    const notice = "Couldn't reach this build to stop it; retrying";
    const notices = async () => (await listRunEvents(db, run.id)).filter((e) => e.text === notice);

    await t.send(t.event("closed", a.externalId));
    for (const wait of [60_000, 120_000]) {
      t.advance(wait);
      await t.alarm();
    }
    expect(await notices()).toEqual([]);
    t.advance(240_000);
    await t.alarm();
    expect(await notices()).toHaveLength(1);
    t.advance(480_000);
    await t.alarm();
    expect(await notices()).toHaveLength(1);
    t.advance(960_000);
    await t.alarm();
    expect(t.runs.of("stop")).toHaveLength(6);
    expect(await notices()).toHaveLength(1);
  });

  test("ticket closed when the stop can't reach the run: stopped in the database, item dropped, stop retried", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    const b = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    await t.stub.requestBuild(pid, b.id);
    const [runA] = await t.runsOf(a.id);
    t.runs.faults.stop = 1;

    await t.send(t.event("closed", a.externalId));

    // Fail closed: the run is ended where the agent will see it (it pushes and opens nothing after this).
    expect(await getRun(db, runA.id)).toMatchObject({ status: "stopped", outcome: "Ticket closed" });
    expect((await t.item(a.externalId))?.state).toBe("dropped");
    expect(await t.alarmAt()).toBe(t.clock.t + 60_000);

    // The next pump stops it for real, and with the slot free B starts.
    t.advance(60_000);
    await t.alarm();
    expect(t.runs.of("stop").map((c) => [c.runId, c.args])).toEqual([
      [runA.id, ["closed"]],
      [runA.id, ["closed"]],
    ]);
    expect((await t.runsOf(b.id))[0]?.status).toBe("running");
    expect((await t.item(a.externalId))?.state).toBe("dropped");
  });

  test("a queued run whose item was dropped is ended, not started", async () => {
    const t = await setup();
    const pid = t.project.id;
    const resumable = await t.existing("dropped");
    const run = await createRun(db, resumable, { attempt: 1, budgetUsd: 5, branch: "phil/x" });
    await updateRun(db, run.id, { status: "queued", startedAt: t.clock.t });
    const never = await t.existing("dropped");
    const unstarted = await createRun(db, never, { attempt: 1, budgetUsd: 5, branch: "phil/y" });

    await t.stub.pumpBuilds(pid);

    expect(t.runs.of("start")).toEqual([]);
    expect(t.runs.of("stop")).toEqual([{ runId: run.id, call: "stop", args: ["dropped"] }]);
    expect(await getRun(db, unstarted.id)).toMatchObject({ status: "stopped", outcome: "The item was dropped" });
    expect((await t.item(never.externalId))?.state).toBe("dropped");
  });
});

describe("ProjectAgent: PR revisions", { timeout: 30_000 }, () => {
  const INSTRUCTION = "Fix the lint errors in checkout.ts.\nKeep the tickbox where it is.";

  // An item whose first attempt opened PR #7 (branch phil/hh-7), a chat, and an Apply over the chat socket
  // for a revise_pr row proposed in that chat.
  async function revisionSetup() {
    const t = await setup();
    const item = await t.existing("pr_open");
    const opened = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: "phil/hh-7" });
    await updateRun(db, opened.id, { status: "pr_open", prNumber: 7, prUrl: t.gh.pr.url, prState: "open", branchPushed: true });
    const chat = await createChat(db, t.project.id);
    const res = await t.stub.fetch(`https://agent.test/chat?projectId=${t.project.id}`, { headers: { Upgrade: "websocket" } });
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const received: { type: string; rows?: ChangeRow[] }[] = [];
    ws.addEventListener("message", (e) => received.push(JSON.parse(e.data as string)));
    // Proposes a revision of PR #7 and applies it; the row as Apply left it.
    const apply = async (instruction = INSTRUCTION): Promise<ChangeRow> => {
      const [row] = await proposeChanges(
        db,
        chat.id,
        [{ kind: "revise_pr", externalId: item.externalId, externalKey: item.externalKey, url: item.externalUrl, title: item.title, field: "revision", from: null, to: instruction.slice(0, 120) }],
        [{ prNumber: 7, instruction, emptyCommit: false }],
      );
      const before = received.filter((m) => m.type === "changes").length;
      ws.send(JSON.stringify({ type: "changes", chatId: chat.id, action: "apply", ids: [row.id] }));
      for (let i = 0; i < 500; i++) {
        const cards = received.filter((m) => m.type === "changes");
        if (cards.length > before) return (cards.at(-1)?.rows ?? []).find((r) => r.id === row.id) as ChangeRow;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out waiting for the changes card; got ${JSON.stringify(received)}`);
    };
    const entry = () => runInDurableObject(t.stub, (_agent: ProjectAgent, state) => state.storage.get(`revision:${item.id}`));
    const updates = () =>
      db.all<{ kind: string; payload_json: string }>("SELECT kind, payload_json FROM ticket_updates WHERE item_id = ? ORDER BY seq", [item.id]);
    // What the chat that asked shows: its messages' text, as a page that reconnects rebuilds them.
    const chatLines = async () => (await chatHistory({ env: env as unknown as Env, db, project: t.project }, chat.id)).messages.map((m) => m.text);
    // The replies the open chat page got that weren't a turn's own: background reports, which name their chat.
    const reports = () => received.filter((m) => m.type === "reply" && "chatId" in m) as unknown as { type: string; chatId: string; text: string }[];
    // Waits for the page to get `n` reports (a socket message arrives after the call that sent it returns).
    const reportsArrive = async (n: number) => {
      for (let i = 0; i < 200 && reports().length < n; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      return reports();
    };
    const prEvent = (merged: boolean): PrEvent => ({
      kind: "pr_closed",
      deliveryId: crypto.randomUUID(),
      repo: "acme/shop",
      prNumber: 7,
      prUrl: "https://github.com/acme/shop/pull/7",
      merged,
      branch: "phil/hh-7",
    });
    // The ending the revision's RunAgent reports.
    const ended = (run: Run, outcome: RevisionEnded["outcome"], extra: Partial<RevisionEnded> = {}): RevisionEnded => ({
      runId: run.id,
      itemId: item.id,
      attempt: run.attempt,
      prNumber: 7,
      instruction: INSTRUCTION,
      chatId: chat.id,
      outcome,
      ...extra,
    });
    return { ...t, item, chat, apply, entry, updates, chatLines, reports, reportsArrive, prEvent, ended };
  }

  test("a revision waits for the slot at pr_open, tells the ticket, then runs on the PR's branch", async () => {
    const t = await revisionSetup();
    const pid = t.project.id;
    // Another item's build holds the slot.
    const busy = await t.existing("ready");
    await t.stub.requestBuild(pid, busy.id);

    expect(await t.apply()).toMatchObject({ kind: "revise_pr", status: "applied", error: null });
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "pr_open", buildQueuedAt: t.clock.t });
    expect(await t.entry()).toEqual({
      prNumber: 7,
      headRef: "phil/hh-7",
      prUrl: "https://github.com/acme/shop/pull/7",
      instruction: INSTRUCTION,
      emptyCommit: false,
      chatId: t.chat.id,
      after: 1,
    });
    // Only the comment: no status, and no label.
    expect((await t.updates()).map((u) => [u.kind, JSON.parse(u.payload_json)])).toEqual([
      ["comment", { body: "Revising the pull request: Fix the lint errors in checkout.ts." }],
    ]);

    // A mention while it waits is handled as for any open PR: the item doesn't go back to triage.
    t.script.intents.push("recheck");
    await t.send(t.mention(t.item.externalId, "@phil recheck"));
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "pr_open", buildQueuedAt: t.clock.t });

    // The slot frees: the revision runs on the PR's own branch, with its number and link.
    const [busyRun] = await t.runsOf(busy.id);
    await updateRun(db, busyRun.id, { status: "pr_open" });
    await t.stub.runFinished(pid);
    const [, revision] = await t.runsOf(t.item.id);
    expect(revision).toMatchObject({
      kind: "revision",
      attempt: 2,
      branch: "phil/hh-7",
      prNumber: 7,
      prUrl: "https://github.com/acme/shop/pull/7",
      prState: "open",
      status: "running",
    });
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "building", buildQueuedAt: null });
    // (Found by run: under load the mention's own pass may have started something else since.)
    expect(t.runs.of("start").find((c) => c.runId === revision.id)).toEqual({
      runId: revision.id,
      call: "start",
      args: [revision.id, { revision: { instruction: INSTRUCTION, emptyCommit: false, chatId: t.chat.id } }],
    });
    // Kept until the run ends.
    expect(await t.entry()).toMatchObject({ prNumber: 7 });
  });

  test("with the slot free the revision starts at once, and a second one is refused", async () => {
    const t = await revisionSetup();
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    expect(revision).toMatchObject({ kind: "revision", branch: "phil/hh-7", prNumber: 7, status: "running" });

    expect(await t.apply("Also rename the helper")).toMatchObject({ status: "failed", error: "a revision or build is already running" });
    expect(await t.runsOf(t.item.id)).toHaveLength(2);
  });

  test.each(["stopped", "failed"] as const)("a %s item whose PR is still open is refused truthfully", async (state) => {
    const t = await revisionSetup();
    await setItem(db, t.item.id, { state });
    expect(await t.apply()).toMatchObject({
      status: "failed",
      error: `PR #7's item is ${state} in Phil; I can only revise a pull request Phil is waiting on.`,
    });
    expect(await t.runsOf(t.item.id)).toHaveLength(1);
  });

  test("a revision of a draft PR is a draft run too, so the PR's summary still says Draft", async () => {
    const t = await revisionSetup();
    const [opened] = await t.runsOf(t.item.id);
    await updateRun(db, opened.id, { draft: true });
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    expect(revision).toMatchObject({ kind: "revision", draft: true });
  });

  test("a revision stopped before its agent started ends as a reported stop: ticket, chat and entry", async () => {
    const t = await revisionSetup();
    // Its agent can't be reached to start it: the run stays queued, never started.
    t.runs.faults.start = 1;
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    expect(revision).toMatchObject({ kind: "revision", status: "queued", startedAt: null });

    expect(await t.stub.stopWork(t.project.id, t.item.id, KEEP_STOP)).toEqual({ ok: true });
    expect(await getRun(db, revision.id)).toMatchObject({ status: "stopped", outcome: "Stopped by you" });
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "pr_open" });
    expect(await t.entry()).toBeUndefined();
    expect((await t.updates()).at(-1)).toMatchObject({ kind: "comment", payload_json: JSON.stringify({ body: "Revision stopped." }) });
    expect((await t.chatLines()).at(-1)).toBe("The revision of PR #7 was stopped.");
    expect(await t.reportsArrive(1)).toEqual([{ type: "reply", chatId: t.chat.id, text: "The revision of PR #7 was stopped." }]);
  });

  test("Stop on a waiting revision tells the chat that asked, once", async () => {
    const t = await revisionSetup();
    const pid = t.project.id;
    const busy = await t.existing("ready");
    await t.stub.requestBuild(pid, busy.id);
    expect(await t.apply()).toMatchObject({ status: "applied" });

    expect(await t.stub.stopWork(pid, t.item.id, KEEP_STOP)).toEqual({ ok: true });
    expect((await t.chatLines()).at(-1)).toBe("The revision of PR #7 was stopped.");
    expect(await t.reportsArrive(1)).toEqual([{ type: "reply", chatId: t.chat.id, text: "The revision of PR #7 was stopped." }]);
  });

  test("Stop on a waiting revision stops only the revision; the item stays pr_open and can be revised again", async () => {
    const t = await revisionSetup();
    const pid = t.project.id;
    const busy = await t.existing("ready");
    await t.stub.requestBuild(pid, busy.id);
    expect(await t.apply()).toMatchObject({ status: "applied" });

    expect(await t.stub.stopWork(pid, t.item.id, KEEP_STOP)).toEqual({ ok: true });
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "pr_open", buildQueuedAt: null });
    expect(await t.entry()).toBeUndefined();
    expect((await t.updates()).map((u) => [u.kind, JSON.parse(u.payload_json)])).toEqual([
      ["comment", { body: "Revising the pull request: Fix the lint errors in checkout.ts." }],
      ["comment", { body: "Revision stopped." }],
    ]);
    expect(await t.runsOf(t.item.id)).toHaveLength(1);

    expect(await t.apply("Rename the helper")).toMatchObject({ status: "applied", error: null });
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "pr_open", buildQueuedAt: t.clock.t });
    expect(await t.entry()).toMatchObject({ instruction: "Rename the helper" });
  });

  test("a waiting revision is forgotten when the ticket loses the phil label", async () => {
    const t = await revisionSetup();
    const busy = await t.existing("ready");
    await t.stub.requestBuild(t.project.id, busy.id);
    expect(await t.apply()).toMatchObject({ status: "applied" });

    await t.send(t.event("unlabeled", t.item.externalId, { label: "phil" }));
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "dropped", buildQueuedAt: null });
    expect(await t.entry()).toBeUndefined();
  });

  test("an entry left with nothing queued or running doesn't block a revision", async () => {
    const t = await revisionSetup();
    await runInDurableObject(t.stub, (_agent: ProjectAgent, state) =>
      state.storage.put(`revision:${t.item.id}`, { prNumber: 7, headRef: "phil/hh-7", prUrl: "", instruction: "old", emptyCommit: false, chatId: "x", after: 1 }),
    );
    expect(await t.apply()).toMatchObject({ status: "applied", error: null });
    const [, revision] = await t.runsOf(t.item.id);
    expect(revision).toMatchObject({ kind: "revision", status: "running" });
    expect(await t.entry()).toMatchObject({ instruction: INSTRUCTION });
  });

  test("a revision's end forgets its request and tells the ticket, once; a request queued after it is kept", async () => {
    const t = await revisionSetup();
    const pid = t.project.id;
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    await updateRun(db, revision.id, { status: "pr_open", outcome: "Pushed ccccccc to PR #7" });
    await setItem(db, t.item.id, { state: "pr_open" });
    const ended: RevisionEnded = {
      runId: revision.id,
      itemId: t.item.id,
      attempt: revision.attempt,
      prNumber: 7,
      instruction: INSTRUCTION,
      chatId: t.chat.id,
      outcome: "pushed",
      sha: "c".repeat(40),
    };
    await t.stub.runFinished(pid, ended);
    expect(await t.entry()).toBeUndefined();
    const comments = async () => (await t.updates()).filter((u) => u.kind === "comment").map((u) => (JSON.parse(u.payload_json) as { body: string }).body);
    expect(await comments()).toEqual(["Revising the pull request: Fix the lint errors in checkout.ts.", "Pushed ccccccc: Fix the lint errors in checkout.ts."]);
    // Only the comment: no status, and no label.
    expect((await t.updates()).map((u) => u.kind)).toEqual(["comment", "comment"]);

    // Reported again (finishing up tried again): the request is gone, but the ending itself names the
    // chat that asked (Task 9 reports to it); the ticket's comment, keyed by the run, isn't queued again.
    await t.stub.runFinished(pid, ended);
    expect(await comments()).toHaveLength(2);

    // The next revision's request isn't taken for the ended one's.
    expect(await t.apply("Rename the helper")).toMatchObject({ status: "applied" });
    await t.stub.runFinished(pid, ended);
    expect(await t.entry()).toMatchObject({ instruction: "Rename the helper" });
  });

  test.each([
    ["no_changes", {}, "Revision made no changes."],
    ["failed", { reason: "Someone pushed to the branch while I worked; ask me again." }, "Revision failed: Someone pushed to the branch while I worked; ask me again."],
    ["stopped", { reason: "Stopped by you" }, "Revision stopped."],
  ] as const)("a revision that ended %s tells the ticket so", async (outcome, extra, comment) => {
    const t = await revisionSetup();
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    await updateRun(db, revision.id, { status: outcome === "no_changes" ? "pr_open" : outcome });
    await t.stub.runFinished(t.project.id, {
      runId: revision.id,
      itemId: t.item.id,
      attempt: revision.attempt,
      prNumber: 7,
      instruction: INSTRUCTION,
      chatId: t.chat.id,
      outcome,
      ...extra,
    });
    expect((await t.updates()).at(-1)).toMatchObject({ kind: "comment", payload_json: JSON.stringify({ body: comment }) });
    expect(await t.entry()).toBeUndefined();
  });

  test("Stop on a running revision stops only the revision: no stop comment, status or labels", async () => {
    const t = await revisionSetup();
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    expect(await t.stub.stopWork(t.project.id, t.item.id, KEEP_STOP)).toEqual({ ok: true });
    expect(t.runs.of("stop")).toEqual([{ runId: revision.id, call: "stop", args: ["user"] }]);
    // The run's ending puts the item back at pr_open and tells the ticket "Revision stopped.".
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "building" });
    expect((await t.updates()).map((u) => u.kind)).toEqual(["comment"]);
  });

  test("Stop on a running revision its agent can't be reached for: the run ends in the database, the item back at pr_open", async () => {
    const t = await revisionSetup();
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    t.runs.faults.stop = 1;
    expect(await t.stub.stopWork(t.project.id, t.item.id, KEEP_STOP)).toEqual({ ok: true });
    expect(await getRun(db, revision.id)).toMatchObject({ status: "stopped", outcome: "Stopped by you" });
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "pr_open" });
  });

  test.each([
    [
      "pushed",
      { sha: "c".repeat(40), summary: "Fixed the **lint** errors in [checkout](https://evil.test/x).\n\nAll green." },
      "Pushed `ccccccc` to PR #7: Fixed the lint errors in checkout. All green. CI will rerun.",
    ],
    ["pushed", { sha: "d".repeat(40) }, "Pushed `ddddddd` to PR #7: Fix the lint errors in checkout.ts. CI will rerun."],
    ["no_changes", {}, "The agent found nothing to change for Fix the lint errors in checkout.ts."],
    [
      "failed",
      { reason: "Someone pushed to the branch while I worked; ask me again." },
      "The revision of PR #7 failed: Someone pushed to the branch while I worked; ask me again.",
    ],
    ["stopped", { reason: "Stopped by you" }, "The revision of PR #7 was stopped."],
  ] as const)("a revision that ended %s reports to the chat that asked, once", async (outcome, extra, report) => {
    const t = await revisionSetup();
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    await updateRun(db, revision.id, { status: outcome === "failed" || outcome === "stopped" ? outcome : "pr_open" });
    await t.stub.runFinished(t.project.id, t.ended(revision, outcome, extra));

    expect((await t.chatLines()).at(-1)).toBe(report);
    expect(await t.reportsArrive(1)).toEqual([{ type: "reply", chatId: t.chat.id, text: report }]);

    // Reported again (finishing up tried again): the chat shows it once, and the page isn't sent it again.
    await t.stub.runFinished(t.project.id, t.ended(revision, outcome, extra));
    expect((await t.chatLines()).filter((line) => line === report)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(t.reports()).toHaveLength(1);
  });

  test("a revision paused on its budget stays building and tells the chat, with no ticket comment", async () => {
    const t = await revisionSetup();
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    const before = (await t.updates()).length;
    // The RunAgent writes the pause and gives up the slot.
    await updateRun(db, revision.id, { status: "needs_you", questionKind: "budget", question: "Budget reached: raise it to go on" });
    await t.stub.runFinished(t.project.id);

    expect(await getItem(db, t.item.id)).toMatchObject({ state: "building" });
    expect((await t.chatLines()).at(-1)).toBe("The revision of PR #7 is waiting on its budget.");
    expect(await t.reportsArrive(1)).toEqual([{ type: "reply", chatId: t.chat.id, text: "The revision of PR #7 is waiting on its budget." }]);
    expect(await t.updates()).toHaveLength(before);
    // The slot freed again (another run's pause or end) says nothing more about this pause.
    await t.stub.runFinished(t.project.id);
    expect((await t.chatLines()).filter((line) => line === "The revision of PR #7 is waiting on its budget.")).toHaveLength(1);

    // Raised, run, and paused again at the new budget: that pause is told too.
    await updateRun(db, revision.id, { status: "running", questionKind: null, question: null, budgetUsd: 10 });
    await updateRun(db, revision.id, { status: "needs_you", questionKind: "budget", question: "Budget reached: raise it to go on" });
    await t.stub.runFinished(t.project.id);
    expect((await t.chatLines()).filter((line) => line === "The revision of PR #7 is waiting on its budget.")).toHaveLength(2);
  });

  test("a revision paused on a question tells the chat once, quoted as plain text; a build's question tells no chat", async () => {
    const t = await revisionSetup();
    const pid = t.project.id;
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    const before = (await t.updates()).length;
    await updateRun(db, revision.id, { status: "needs_you", questionKind: "ask", question: "Should I keep the **old** helper? See [the docs](https://evil.test/x)." });
    await t.stub.runFinished(pid);
    await t.stub.runFinished(pid);

    const asking = "The revision of PR #7 is asking: Should I keep the old helper? See the docs. Answer it on the item page.";
    expect((await t.chatLines()).filter((line) => line === asking)).toHaveLength(1);
    expect(await t.reportsArrive(1)).toEqual([{ type: "reply", chatId: t.chat.id, text: asking }]);
    expect(await t.updates()).toHaveLength(before);

    // Answered, and paused again on the factory budget: told with the budget line.
    await updateRun(db, revision.id, { status: "running", questionKind: null, question: null, round: revision.round + 1 });
    await updateRun(db, revision.id, { status: "needs_you", questionKind: "factory_budget", question: "Paused: the factory budget is used up." });
    await t.stub.runFinished(pid);
    expect((await t.chatLines()).at(-1)).toBe("The revision of PR #7 is waiting on its budget.");

    // A build's question: no chat hears it.
    const lines = (await t.chatLines()).length;
    const other = await t.existing("ready");
    await updateRun(db, revision.id, { status: "stopped" });
    await setItem(db, t.item.id, { state: "pr_open" });
    await t.stub.requestBuild(pid, other.id);
    const [build] = await t.runsOf(other.id);
    await updateRun(db, build.id, { status: "needs_you", questionKind: "ask", question: "Which provider?" });
    await t.stub.runFinished(pid);
    expect(await t.chatLines()).toHaveLength(lines);
  });

  test("a chat report that can't be written is logged; the ticket still hears, and the next build starts", async () => {
    const t = await revisionSetup();
    const pid = t.project.id;
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    const next = await t.existing("ready");
    await t.stub.requestBuild(pid, next.id);
    expect(await t.runsOf(next.id)).toEqual([]);

    await updateRun(db, revision.id, { status: "failed" });
    await setItem(db, t.item.id, { state: "pr_open" });
    t.faults.chatRead = true;
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await t.stub.runFinished(pid, t.ended(revision, "failed", { reason: "The pull request's branch is gone." }));
      expect(logged).toHaveBeenCalledWith(
        "revision.chat_report_failed",
        expect.objectContaining({ runId: revision.id, itemId: t.item.id, chatId: t.chat.id, error: expect.stringContaining("D1 unavailable") }),
      );
    } finally {
      logged.mockRestore();
      t.faults.chatRead = false;
    }
    expect((await t.updates()).at(-1)).toMatchObject({ kind: "comment", payload_json: JSON.stringify({ body: "Revision failed: The pull request's branch is gone." }) });
    expect(await t.runsOf(next.id)).toMatchObject([{ status: "running" }]);
  });

  test("a revision whose chat is gone, or that names none, still tells the ticket", async () => {
    const t = await revisionSetup();
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    await updateRun(db, revision.id, { status: "failed" });
    await db.run("DELETE FROM chats WHERE id = ?", [t.chat.id]);
    await t.stub.runFinished(t.project.id, t.ended(revision, "failed", { reason: "The pull request's branch is gone." }));
    expect((await t.updates()).at(-1)).toMatchObject({ kind: "comment", payload_json: JSON.stringify({ body: "Revision failed: The pull request's branch is gone." }) });

    // One started before revisions carried their chat.
    const other = await revisionSetup();
    expect(await other.apply()).toMatchObject({ status: "applied" });
    const [, older] = await other.runsOf(other.item.id);
    await updateRun(db, older.id, { status: "stopped" });
    await other.stub.runFinished(other.project.id, other.ended(older, "stopped", { chatId: "", reason: "Stopped by you" }));
    expect((await other.updates()).at(-1)).toMatchObject({ kind: "comment", payload_json: JSON.stringify({ body: "Revision stopped." }) });
    expect(await other.chatLines()).toEqual([]);
  });

  test.each([
    [true, "merged"],
    [false, "pr_open"],
  ] as const)("the PR merging or closing (merged: %s) while a revision waits drops it and tells the chat", async (merged, state) => {
    const t = await revisionSetup();
    const pid = t.project.id;
    const busy = await t.existing("ready");
    await t.stub.requestBuild(pid, busy.id);
    expect(await t.apply()).toMatchObject({ status: "applied" });

    await t.stub.handlePrEvent(pid, t.prEvent(merged));

    expect(await getItem(db, t.item.id)).toMatchObject({ state, buildQueuedAt: null });
    expect(await t.entry()).toBeUndefined();
    const report = `PR #7 was ${merged ? "merged" : "closed"}, so I dropped the revision.`;
    expect((await t.chatLines()).at(-1)).toBe(report);
    expect(await t.reportsArrive(1)).toEqual([{ type: "reply", chatId: t.chat.id, text: report }]);
    // No "Revision stopped." on the ticket: the PR's own comment says what happened.
    expect((await t.updates()).map((u) => JSON.parse(u.payload_json).body).filter(Boolean)).not.toContain("Revision stopped.");

    // The slot frees: the dropped revision doesn't run.
    const [busyRun] = await t.runsOf(busy.id);
    await updateRun(db, busyRun.id, { status: "pr_open" });
    await t.stub.runFinished(pid);
    expect(await t.runsOf(t.item.id)).toHaveLength(1);
  });

  test.each([
    [true, "merged", "The pull request was merged"],
    [false, "pr_open", "The pull request was closed"],
  ] as const)("the PR merging or closing (merged: %s) while a revision runs stops it; its ending says so in the chat, not on the ticket", async (merged, state, outcome) => {
    const t = await revisionSetup();
    const pid = t.project.id;
    expect(await t.apply()).toMatchObject({ status: "applied" });
    const [, revision] = await t.runsOf(t.item.id);
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "building" });

    // Its agent can't be reached: the run is ended in the database with the PR's outcome.
    t.runs.faults.stop = 1;
    await t.stub.handlePrEvent(pid, t.prEvent(merged));

    expect(await getItem(db, t.item.id)).toMatchObject({ state });
    expect(t.runs.of("stop")).toEqual([{ runId: revision.id, call: "stop", args: [merged ? "pr_merged" : "pr_closed"] }]);
    expect(await getRun(db, revision.id)).toMatchObject({ status: "stopped", outcome });
    expect((await t.kinds(t.item.id)).includes("pr_closed")).toBe(!merged);

    // The RunAgent's ending: no "Revision stopped." for the ticket, and the item isn't put back.
    await t.stub.runFinished(pid, t.ended(revision, "stopped", { reason: outcome }));
    const bodies = (await t.updates()).map((u) => (JSON.parse(u.payload_json) as { body?: string }).body).filter(Boolean);
    expect(bodies).not.toContain("Revision stopped.");
    expect(bodies.at(-1)).toMatch(merged ? /^PR merged: / : /^PR closed without merging: /);
    expect(await getItem(db, t.item.id)).toMatchObject({ state });
    const report = `PR #7 was ${merged ? "merged" : "closed"}, so I dropped the revision.`;
    expect((await t.chatLines()).at(-1)).toBe(report);
  });

  test("a merged PR isn't revised", async () => {
    const t = await revisionSetup();
    t.gh.pr.state = "closed";
    t.gh.pr.merged = true;
    expect(await t.apply()).toMatchObject({ status: "failed", error: "PR #7 is merged; there's nothing to revise." });
    expect(await getItem(db, t.item.id)).toMatchObject({ state: "pr_open", buildQueuedAt: null });
    expect(await t.entry()).toBeUndefined();
    expect(await t.updates()).toEqual([]);
    expect(await t.runsOf(t.item.id)).toHaveLength(1);
  });
});

describe("ProjectAgent: the factory budget", { timeout: 30_000 }, () => {
  const WAITING = { ...WEEK_REFUSAL, text: "Waiting for budget: this week's $5.00 limit is nearly used (resets Monday)." };
  const budgetWaitKey = (t: Awaited<ReturnType<typeof setup>>, itemId: string) =>
    runInDurableObject(t.stub, (_agent: ProjectAgent, state) => state.storage.get(`budgetWait:${itemId}`));

  test("pumpBuilds starts nothing when the estimate doesn't fit, and records budget_wait once", async () => {
    const t = await setup();
    const pid = t.project.id;
    const item = await t.existing("ready");
    t.ledger.refuse = WEEK_REFUSAL;

    expect(await t.stub.requestBuild(pid, item.id)).toEqual({ ok: true });
    expect(await t.runsOf(item.id)).toEqual([]);
    expect(t.runs.calls).toEqual([]);
    expect(await t.item(item.externalId)).toMatchObject({ state: "ready" });
    expect((await t.item(item.externalId))?.buildQueuedAt).not.toBeNull();
    const events = await listEvents(db, item.id);
    expect(events.at(-1)).toMatchObject({ kind: "budget_wait", detail: WAITING });
    expect(t.ledger.calls.filter((c) => c.op === "canStart")).toEqual([
      { op: "canStart", estimateUsd: expect.any(Number), who: { projectId: pid } },
    ]);
    // Settled: the Ledger's release pumps again, not a retry alarm.
    expect(await t.alarmAt()).toBeNull();

    // Pumped again while it still doesn't fit (the Ledger releasing a project that isn't at a limit):
    // nothing changes that anyone can see.
    await t.stub.pumpBuilds(pid);
    await t.stub.budgetReleased(pid);
    await t.stub.budgetReleased(pid);
    expect((await t.kinds(item.id)).filter((k) => k === "budget_wait")).toHaveLength(1);
    expect(t.runs.calls).toEqual([]);
    expect(await t.alarmAt()).toBeNull();

    t.ledger.refuse = null;
    await t.stub.pumpBuilds(pid);
    const [run] = await t.runsOf(item.id);
    expect(run.status).toBe("running");
  });

  test("the estimate is $1 with fewer than 3 finished builds", async () => {
    const t = await setup();
    const pid = t.project.id;
    const item = await t.existing("ready");
    t.ledger.refuse = WEEK_REFUSAL;

    t.faults.endedRuns = [2, 4];
    await t.stub.requestBuild(pid, item.id);
    t.faults.endedRuns = [2, 3, 4];
    await t.stub.pumpBuilds(pid);

    expect(t.ledger.calls.filter((c) => c.op === "canStart").map((c) => (c as { estimateUsd: number }).estimateUsd)).toEqual([1, 3]);
  });

  test("a queued (answered) run also waits on canStart", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);
    await updateRun(db, run.id, { status: "needs_you", question: "Which page?", questionKind: "ask" });
    await t.stub.runFinished(pid);

    t.ledger.refuse = WEEK_REFUSAL;
    expect(await t.stub.answerRun(pid, a.id, "The cart page")).toEqual({ ok: true });
    expect((await getRun(db, run.id))?.status).toBe("queued");
    expect(t.runs.of("start")).toHaveLength(1);
    expect((await listEvents(db, a.id)).at(-1)).toMatchObject({ kind: "budget_wait", detail: WAITING });

    t.ledger.refuse = null;
    await t.stub.pumpBuilds(pid);
    expect(t.runs.of("start").map((c) => c.runId)).toEqual([run.id, run.id]);
    expect((await getRun(db, run.id))?.status).toBe("running");
  });

  test("canStart throwing retries the pump later and starts nothing", async () => {
    const t = await setup();
    const pid = t.project.id;
    const item = await t.existing("ready");
    t.ledger.fail.canStart = new Error("Network connection lost.");

    expect(await t.stub.requestBuild(pid, item.id)).toEqual({ ok: true });
    expect(await t.runsOf(item.id)).toEqual([]);
    expect(await t.kinds(item.id)).not.toContain("budget_wait");
    expect(await t.alarmAt()).toBe(t.clock.t + MINUTE);

    t.ledger.fail.canStart = undefined;
    t.advance(MINUTE);
    await t.alarm();
    const [run] = await t.runsOf(item.id);
    expect(run.status).toBe("running");
  });

  test("a build estimate that can't be read retries the pump later and starts nothing", async () => {
    const t = await setup();
    const pid = t.project.id;
    const item = await t.existing("ready");
    await setItem(db, item.id, { buildQueuedAt: t.clock.t });
    t.faults.endedRunsFail = true;

    // A run gave up the slot: its pump reads the estimate. Called inside the agent, not over RPC (a
    // rejection there is logged as uncaught); it must not throw.
    const thrown = await runInDurableObject(t.stub, (agent: ProjectAgent) =>
      agent.runFinished(pid).then(
        () => null,
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      ),
    );
    expect(thrown).toBeNull();
    expect(await t.runsOf(item.id)).toEqual([]);
    expect(await t.alarmAt()).toBe(t.clock.t + MINUTE);

    t.faults.endedRunsFail = false;
    t.advance(MINUTE);
    await t.alarm();
    expect((await t.runsOf(item.id))[0]?.status).toBe("running");
  });

  test("budgetReleased resumes factory_budget runs, pumps, and wakes budget-waiting items", async () => {
    const t = await setup();
    const pid = t.project.id;
    // A run the factory budget paused.
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);
    t.ledger.refuse = WEEK_REFUSAL;
    await updateRun(db, run.id, { status: "needs_you", question: "Paused", questionKind: "factory_budget" });
    await t.stub.runFinished(pid);
    expect(t.runs.of("resumeFromFactoryBudget")).toEqual([]);
    t.ledger.refuse = null;
    // An item whose triage pass the factory budget refused.
    const w = await t.existing("checking");
    t.script.triage.push(new FactoryBudgetError(WEEK_REFUSAL));
    await t.send(t.comment(w.externalId, "Bump."));
    t.advance(COALESCE_MS);
    await t.alarm();
    expect(await budgetWaitKey(t, w.id)).toBeDefined();
    // One that moved on since (a later pass ran it): its stale key is dropped, and it isn't woken.
    const moved = await t.existing("waiting");
    await runInDurableObject(t.stub, (_agent: ProjectAgent, state) => state.storage.put(`budgetWait:${moved.id}`, t.clock.t));
    await setItem(db, moved.id, { state: "ready" });

    t.advance(1);
    await t.stub.budgetReleased(pid);

    expect(t.runs.of("resumeFromFactoryBudget").map((c) => c.runId)).toEqual([run.id]);
    expect(t.runs.of("start").map((c) => c.runId)).toEqual([run.id, run.id]);
    expect((await getRun(db, run.id))?.status).toBe("running");
    expect(await t.item(w.externalId)).toMatchObject({ state: "checking", pendingSince: t.clock.t });
    expect(await budgetWaitKey(t, w.id)).toBeUndefined();
    expect(await budgetWaitKey(t, moved.id)).toBeUndefined();
    expect((await t.item(moved.externalId))?.pendingSince).toBeNull();
    expect(await t.alarmAt()).toBe(t.clock.t + COALESCE_MS);

    // Released again: nothing left to resume or wake, and nothing new in any feed.
    const before = { w: await t.kinds(w.id), a: await t.kinds(a.id) };
    await t.stub.budgetReleased(pid);
    expect(t.runs.of("resumeFromFactoryBudget")).toHaveLength(1);
    expect(await t.kinds(w.id)).toEqual(before.w);
    expect(await t.kinds(a.id)).toEqual(before.a);

    // The woken item's pass runs.
    t.advance(COALESCE_MS);
    await t.alarm();
    expect(t.calls.triage).toBe(2);
    expect((await t.item(w.externalId))?.state).toBe("ready");
  });

  // The Ledger refuses a call and lists the project at once; the run writes its pause only later. A
  // release in between finds nothing paused, and takes the project off the list.
  test("a pause written after the release that should have resumed it is resumed by the pump once the budget fits", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);
    expect(run.status).toBe("running");

    // The release lands while the run is still running: nothing to resume.
    await t.stub.budgetReleased(pid);
    expect(t.runs.of("resumeFromFactoryBudget")).toEqual([]);

    // The pause is written, and the run gives up the slot (its releaseSlot calls runFinished). The
    // budget still doesn't fit: the run stays paused, and canStart's refusal lists the project again.
    t.ledger.refuse = WEEK_REFUSAL;
    await updateRun(db, run.id, { status: "needs_you", question: "Paused", questionKind: "factory_budget" });
    const canStarts = t.ledger.calls.filter((c) => c.op === "canStart").length;
    await t.stub.runFinished(pid);
    expect(t.runs.of("resumeFromFactoryBudget")).toEqual([]);
    expect((await getRun(db, run.id))?.status).toBe("needs_you");
    expect(t.ledger.calls.filter((c) => c.op === "canStart").slice(canStarts)).toEqual([
      { op: "canStart", estimateUsd: expect.any(Number), who: { projectId: pid } },
    ]);
    // A paused run shows its pause, not a budget wait.
    expect(await t.kinds(a.id)).not.toContain("budget_wait");

    // The limit is raised: the Ledger releases the listed project, and the run resumes and builds.
    t.ledger.refuse = null;
    await t.stub.budgetReleased(pid);
    expect(t.runs.of("resumeFromFactoryBudget").map((c) => c.runId)).toEqual([run.id]);
    expect(t.runs.of("start").map((c) => c.runId)).toEqual([run.id, run.id]);
    expect((await getRun(db, run.id))?.status).toBe("running");
  });

  test("the pump resumes a factory_budget pause it finds when the budget fits, with no release", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);
    await updateRun(db, run.id, { status: "needs_you", question: "Paused", questionKind: "factory_budget" });

    await t.stub.runFinished(pid);

    expect(t.runs.of("resumeFromFactoryBudget").map((c) => c.runId)).toEqual([run.id]);
    expect((await getRun(db, run.id))?.status).toBe("running");
  });

  test("budgetReleased clears more budget waits than one storage delete takes", async () => {
    const t = await setup();
    await runInDurableObject(t.stub, async (_agent: ProjectAgent, state) => {
      for (let i = 0; i < 130; i++) await state.storage.put(`budgetWait:gone-${i}`, t.clock.t);
    });

    await t.stub.budgetReleased(t.project.id);

    expect(await runInDurableObject(t.stub, async (_a: ProjectAgent, state) => (await state.storage.list({ prefix: "budgetWait:" })).size)).toBe(0);
  });

  test("an item whose readiness check was refused after triage is checked again once released", async () => {
    const t = await setup();
    const pid = t.project.id;
    const w = await t.existing("checking");
    t.script.readiness.push(new FactoryBudgetError(WEEK_REFUSAL));
    await t.send(t.comment(w.externalId, "Bump."));
    t.advance(COALESCE_MS);
    await t.alarm();
    expect(await t.item(w.externalId)).toMatchObject({ state: "checking", pendingSince: null });
    expect((await t.kinds(w.id)).at(-1)).toBe("budget_wait");
    expect(t.calls.readiness).toBe(1);

    await t.stub.budgetReleased(pid);
    t.advance(COALESCE_MS);
    await t.alarm();

    expect(t.calls.readiness).toBe(2);
    expect(await t.kinds(w.id)).toContain("ready");
    expect((await t.item(w.externalId))?.state).toBe("building");
    expect(await budgetWaitKey(t, w.id)).toBeUndefined();
  });

  test("a refusal with a new limit or reset records budget_wait again; one differing only in spend doesn't", async () => {
    const t = await setup();
    const pid = t.project.id;
    const item = await t.existing("ready");
    const waits = async () => (await listEvents(db, item.id)).filter((e) => e.kind === "budget_wait");
    t.ledger.refuse = WEEK_REFUSAL;
    await t.stub.requestBuild(pid, item.id);
    expect(await waits()).toHaveLength(1);

    // The limit is raised to $8; the estimate still doesn't fit.
    t.ledger.refuse = { ...WEEK_REFUSAL, limitUsd: 8, spentUsd: 6 };
    await t.stub.budgetReleased(pid);
    expect((await waits()).at(-1)?.detail).toEqual({
      ...WEEK_REFUSAL,
      limitUsd: 8,
      spentUsd: 6,
      text: "Waiting for budget: this week's $8.00 limit is nearly used (resets Monday).",
    });
    expect(await waits()).toHaveLength(2);

    // More spent, same limit and reset: nothing new.
    t.ledger.refuse = { ...WEEK_REFUSAL, limitUsd: 8, spentUsd: 7 };
    await t.stub.budgetReleased(pid);
    expect(await waits()).toHaveLength(2);

    // The week reset, and now the month limit blocks.
    const month = { limit: "month" as const, spentUsd: 24.5, limitUsd: 25, resetsAt: Date.UTC(2027, 0, 1), timezone: "UTC" };
    t.ledger.refuse = month;
    await t.stub.budgetReleased(pid);
    expect(await waits()).toHaveLength(3);
    expect((await waits()).at(-1)?.detail).toMatchObject({ limit: "month", limitUsd: 25 });
  });

  test("a pass refused again after a release records budget_wait once", async () => {
    const t = await setup();
    const w = await t.existing("checking");
    t.script.triage.push(new FactoryBudgetError(WEEK_REFUSAL), new FactoryBudgetError(WEEK_REFUSAL));
    await t.send(t.comment(w.externalId, "Bump."));
    t.advance(COALESCE_MS);
    await t.alarm();
    await t.stub.budgetReleased(t.project.id);
    t.advance(COALESCE_MS);
    await t.alarm();

    expect(t.calls.triage).toBe(2);
    expect((await t.kinds(w.id)).filter((k) => k === "budget_wait")).toHaveLength(1);
    expect(await budgetWaitKey(t, w.id)).toBeDefined();
  });

  test("a paused run that can't be reached on release is resumed by the pump's retry; the rest go ahead", async () => {
    const t = await setup();
    const pid = t.project.id;
    const a = await t.existing("ready");
    await t.stub.requestBuild(pid, a.id);
    const [run] = await t.runsOf(a.id);
    t.ledger.refuse = WEEK_REFUSAL;
    await updateRun(db, run.id, { status: "needs_you", question: "Paused", questionKind: "factory_budget" });
    await t.stub.runFinished(pid);
    t.ledger.refuse = null;
    const b = await t.existing("ready");
    await setItem(db, b.id, { buildQueuedAt: t.clock.t });
    const w = await t.existing("checking");
    await runInDurableObject(t.stub, (_agent: ProjectAgent, state) => state.storage.put(`budgetWait:${w.id}`, t.clock.t));

    t.runs.faults.resumeFromFactoryBudget = 1;
    await t.stub.budgetReleased(pid);
    // The rest went ahead: the slot was filled and the waiting item woken.
    expect((await t.runsOf(b.id))[0]?.status).toBe("running");
    expect((await t.item(w.externalId))?.pendingSince).toBe(t.clock.t);
    expect((await getRun(db, run.id))?.status).toBe("needs_you");
    // The pump is retried later (with backoff), the slot busy or not.
    const retryAt = await runInDurableObject(t.stub, (_agent: ProjectAgent, state) => state.storage.get<number>("pumpRetryAt"));
    expect(retryAt).toBe(t.clock.t + MINUTE);

    t.advance(MINUTE);
    await t.alarm();
    // Resumed; it waits for the slot b holds.
    expect((await getRun(db, run.id))?.status).toBe("queued");
  });
});

describe("ProjectAgent with the real RunAgent", { timeout: 30_000 }, () => {
  test("ready → start → ticket closed → finish → runFinished → the next item starts", async () => {
    const t = await setup();
    const pid = t.project.id;
    const sandbox = new FakeSandbox();
    sandbox.script(SWEEP_COMMAND, {});
    // Far ahead, so the run agents' alarms don't fire on their own; the test runs them.
    const FUTURE = Date.now() + 365 * 24 * 3600_000;
    RunAgent.testDefaults = { sandbox: () => sandbox, now: () => FUTURE };
    try {
      await runInDurableObject(t.stub, (agent: ProjectAgent) => {
        agent.hooks = { ...agent.hooks, runAgent: undefined };
      });
      const a = await t.existing("ready");
      const b = await t.existing("ready");
      await t.stub.requestBuild(pid, a.id);
      await t.stub.requestBuild(pid, b.id);
      const [runA] = await t.runsOf(a.id);
      expect(runA.status).toBe("running");
      expect(await t.runsOf(b.id)).toEqual([]);
      // The real run agent queued the ticket's start updates (and poked the project to deliver them).
      const keys = await db.all<{ idempotency_key: string }>("SELECT idempotency_key FROM ticket_updates WHERE item_id = ? ORDER BY seq", [a.id]);
      expect(keys.map((r) => r.idempotency_key)).toEqual([
        `run:${runA.id}:start:unlabel:phil-pr`,
        `run:${runA.id}:start:unlabel:phil-failed`,
        `run:${runA.id}:start:status`,
        `run:${runA.id}:start:comment`,
      ]);

      await t.send(t.event("closed", a.externalId));
      expect((await t.item(a.externalId))?.state).toBe("dropped");

      // A's agent finishes up: the run ends stopped, its sandbox goes, and it tells the project.
      expect(await runDurableObjectAlarm(env.RUN_AGENT.getByName(runA.id))).toBe(true);
      expect(await getRun(db, runA.id)).toMatchObject({ status: "stopped", outcome: "Ticket closed" });
      expect((await t.item(a.externalId))?.state).toBe("dropped");
      expect(sandbox.destroyed).toBe(true);
      expect(sandbox.execs.some((e) => e.command.includes("git push"))).toBe(false);

      const [runB] = await t.runsOf(b.id);
      expect(runB).toMatchObject({ status: "running", attempt: 1 });
      expect((await t.item(b.externalId))?.state).toBe("building");
    } finally {
      RunAgent.testDefaults = undefined;
    }
  });
});

describe("ProjectAgent: ticket updates", { timeout: 30_000 }, () => {
  // The project's agent with a FakeTicketAdapter, and items whose tickets it knows.
  async function syncSetup() {
    const t = await setup("linear");
    const tickets = new FakeTicketAdapter();
    tickets.clock = () => t.clock.t;
    let lists = 0;
    const list = tickets.listStatuses.bind(tickets);
    tickets.listStatuses = async () => {
      lists++;
      return list();
    };
    await runInDurableObject(t.stub, (agent: ProjectAgent) => {
      agent.hooks = { ...agent.hooks, adapter: () => tickets };
    });
    let n = 0;
    const syncItem = async (): Promise<Item> => {
      const ticket = linearTicket(++n, { externalId: `issue-${crypto.randomUUID()}` });
      tickets.tickets.push(ticket);
      tickets.statusOf.set(ticket.externalId, "s-todo");
      const { item } = await upsertItem(db, t.project.id, {
        kind: "linear",
        externalId: ticket.externalId,
        externalKey: ticket.externalKey,
        externalUrl: ticket.url,
        title: ticket.title,
      });
      return item;
    };
    const statusOf = (itemId: string) =>
      db.all<{ idempotency_key: string; status: string }>("SELECT idempotency_key, status FROM ticket_updates WHERE item_id = ? ORDER BY seq", [itemId]);
    return { ...t, tickets, syncItem, statusOf, lists: () => lists };
  }

  test("the alarm delivers due updates, also while the project is paused, and re-arms for the next due row", async () => {
    const t = await syncSetup();
    const pid = t.project.id;
    const a = await t.syncItem();
    const b = await t.syncItem();
    await enqueueTicketUpdates(db, a, [{ key: `a-${a.id}`, kind: "comment", body: "Started building." }], t.clock.t);
    await enqueueTicketUpdates(db, b, [{ key: `b-${b.id}`, kind: "comment", body: "Retrying." }], t.clock.t);
    // B's comment is due in five minutes (a retry, say).
    await db.run("UPDATE ticket_updates SET next_attempt_at = ? WHERE item_id = ?", [t.clock.t + 5 * MINUTE, b.id]);

    // The poke delivers what is due and arms the alarm for the rest.
    await t.stub.deliverTicketUpdates(pid);
    expect(t.tickets.postedComments.map((c) => c.body)).toEqual(["Started building."]);
    expect(await t.alarmAt()).toBe(t.clock.t + 5 * MINUTE);

    // Paused: delivery costs no model spend, so it goes on.
    await updateProject(db, pid, { status: "paused" });
    t.advance(5 * MINUTE);
    expect(await t.alarm()).toBe(true);
    expect(t.tickets.postedComments.map((c) => c.body)).toEqual(["Started building.", "Retrying."]);
    expect((await t.statusOf(b.id)).map((r) => r.status)).toEqual(["delivered"]);
    expect(await t.alarmAt()).toBeNull();

    // A row that fails is tried again from the alarm, while still paused.
    const c = await t.syncItem();
    await enqueueTicketUpdates(db, c, [{ key: `c-${c.id}`, kind: "comment", body: "PR opened: https://github.com/acme/shop/pull/1" }], t.clock.t);
    t.tickets.failNext("postComment");
    await t.stub.deliverTicketUpdates(pid);
    expect(await t.alarmAt()).toBe(t.clock.t + MINUTE);
    t.advance(MINUTE);
    expect(await t.alarm()).toBe(true);
    expect((await t.statusOf(c.id)).map((r) => r.status)).toEqual(["delivered"]);
    expect(await t.alarmAt()).toBeNull();
  });

  test("Retry sync re-sends only the failed updates and the state returns to in_sync", async () => {
    const t = await syncSetup();
    const pid = t.project.id;
    const a = await t.syncItem();
    const other = await t.syncItem();
    await enqueueTicketUpdates(
      db,
      a,
      [
        { key: `done-${a.id}`, kind: "comment", body: "Started building." },
        { key: `fail-${a.id}`, kind: "comment", body: "PR opened: https://github.com/acme/shop/pull/1" },
        { key: `label-${a.id}`, kind: "add_label", label: "phil-pr" },
      ],
      t.clock.t,
    );
    await enqueueTicketUpdates(db, other, [{ key: `other-${other.id}`, kind: "comment", body: "Other ticket" }], t.clock.t);
    const idOf = async (key: string) => (await db.first<{ id: string }>("SELECT id FROM ticket_updates WHERE idempotency_key = ?", [key]))?.id as string;
    await markDelivered(db, await idOf(`done-${a.id}`), t.clock.t);
    await markFailed(db, await idOf(`fail-${a.id}`), { attempts: 27, error: "HTTP 500" });
    await markFailed(db, await idOf(`other-${other.id}`), { attempts: 27, error: "HTTP 500" });
    // The label is still waiting for its turn behind the failed comment; it is not re-sent twice.
    expect(await syncStateOf(db, a.id)).toBe("failed");

    expect(await t.stub.retrySync(pid, a.id)).toEqual({ ok: true });
    expect(t.tickets.postedComments.map((c) => c.body)).toEqual(["PR opened: https://github.com/acme/shop/pull/1"]);
    expect((await t.statusOf(a.id)).map((r) => [r.idempotency_key, r.status])).toEqual([
      [`done-${a.id}`, "delivered"],
      [`fail-${a.id}`, "delivered"],
      [`label-${a.id}`, "delivered"],
    ]);
    expect(await syncStateOf(db, a.id)).toBe("in_sync");
    // Another item's failed update is left as it was.
    expect((await t.statusOf(other.id)).map((r) => r.status)).toEqual(["failed"]);
  });

  test("Retry sync with nothing failed is 409 and sends nothing", async () => {
    const t = await syncSetup();
    const a = await t.syncItem();
    await enqueueTicketUpdates(db, a, [{ key: `p-${a.id}`, kind: "comment", body: "Pending" }], t.clock.t + MINUTE);
    expect(await t.stub.retrySync(t.project.id, a.id)).toEqual({ ok: false, status: 409, error: "Nothing to retry" });
    expect(await t.stub.retrySync(t.project.id, crypto.randomUUID())).toMatchObject({ ok: false, status: 404 });
    expect(t.tickets.postedComments).toEqual([]);
    expect((await t.statusOf(a.id)).map((r) => r.status)).toEqual(["pending"]);
  });

  test("team statuses are read once per hour", async () => {
    const t = await syncSetup();
    const pid = t.project.id;
    const building = async () => {
      const item = await t.syncItem();
      await setItem(db, item.id, { state: "building" });
      await enqueueTicketUpdates(db, item, [{ key: `b-${item.id}`, kind: "status", step: "building" }], t.clock.t);
      await t.stub.deliverTicketUpdates(pid);
      expect((await t.statusOf(item.id)).map((r) => r.status)).toEqual(["delivered"]);
    };

    await building();
    expect(t.lists()).toBe(1);
    t.advance(59 * MINUTE);
    await building();
    expect(t.lists()).toBe(1);
    t.advance(2 * MINUTE);
    await building();
    expect(t.lists()).toBe(2);
    expect(t.tickets.statusSets).toHaveLength(3);
  });

  // The agent's GitHub: each PR number's state, and the numbers it was asked about. A lookup of a number
  // not set throws.
  async function prSetup() {
    const t = await syncSetup();
    const prs = new Map<number, { state: "open" | "closed"; merged: boolean }>();
    const looked: number[] = [];
    const github: PrClient = {
      async branchExists() {
        throw new Error("not used");
      },
      async openPullRequest() {
        throw new Error("not used");
      },
      async getPullRequest(_repo, n) {
        looked.push(n);
        const pr = prs.get(n);
        if (!pr) throw new Error(`GitHub pull request lookup failed: 404 (${n})`);
        return { ...pr };
      },
      async defaultBranch() {
        throw new Error("not used");
      },
      async commentOnPullRequest() {
        throw new Error("not used");
      },
    };
    await runInDurableObject(t.stub, (agent: ProjectAgent) => {
      agent.hooks = { ...agent.hooks, github };
    });
    // An item in `state` whose run opened PR `n`, open on GitHub.
    const withPr = async (state: Item["state"], n: number) => {
      const item = await t.syncItem();
      await setItem(db, item.id, { state });
      const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: `phil/${n}` });
      const url = `https://github.com/acme/shop/pull/${n}`;
      await updateRun(db, run.id, { status: "pr_open", prNumber: n, prUrl: url, prState: "open", branchPushed: true });
      prs.set(n, { state: "open", merged: false });
      return { item: (await getItem(db, item.id)) as Item, run: (await getRun(db, run.id)) as Run, url };
    };
    const bodies = (item: Item) => t.tickets.postedComments.filter((c) => c.externalId === item.externalId).map((c) => c.body);
    const prEvent = (n: number, merged: boolean, deliveryId: string = crypto.randomUUID()): PrEvent => ({
      kind: "pr_closed",
      deliveryId,
      repo: "acme/shop",
      prNumber: n,
      prUrl: `https://github.com/acme/shop/pull/${n}`,
      merged,
      branch: `phil/${n}`,
    });
    return { ...t, prs, looked, withPr, bodies, prEvent };
  }

  test("the safety check runs every 15 minutes while a Phil PR is open, covers stopped and dropped items, and stops when none is left", async () => {
    // PR numbers are unique to this test's project: other tests share the database.
    const t = await prSetup();
    const pid = t.project.id;
    const stopped = await t.withPr("stopped", 31);
    const dropped = await t.withPr("dropped", 32);

    // Any scheduling pass arms the check while a PR is open.
    await t.stub.deliverTicketUpdates(pid);
    expect(await t.alarmAt()).toBe(t.clock.t + 15 * MINUTE);

    t.advance(15 * MINUTE);
    expect(await t.alarm()).toBe(true);
    expect(t.looked).toEqual([31, 32]);
    expect(await t.alarmAt()).toBe(t.clock.t + 15 * MINUTE);

    // The stopped item's PR merged with no webhook: the check records it, and the ticket hears it.
    t.prs.set(31, { state: "closed", merged: true });
    t.advance(15 * MINUTE);
    await t.alarm();
    expect(t.looked).toEqual([31, 32, 31, 32]);
    expect(await getItem(db, stopped.item.id)).toMatchObject({ state: "stopped" });
    expect(await getRun(db, stopped.run.id)).toMatchObject({ prState: "merged", prClosedAt: t.clock.t });
    expect(t.bodies(stopped.item)).toEqual([`PR merged: ${stopped.url}`]);
    expect(await t.alarmAt()).toBe(t.clock.t + 15 * MINUTE);

    // The dropped item's PR closed: a comment only. No PR is left open, so the check stops.
    t.prs.set(32, { state: "closed", merged: false });
    t.advance(15 * MINUTE);
    await t.alarm();
    expect(t.looked).toEqual([31, 32, 31, 32, 32]);
    expect(await getItem(db, dropped.item.id)).toMatchObject({ state: "dropped" });
    expect(t.bodies(dropped.item)).toEqual([`PR closed without merging: ${dropped.url}.`]);
    expect(await t.alarmAt()).toBeNull();
  });

  test("a PR webhook is recorded once and delivered at once; a redelivery changes nothing", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const { item, url } = await t.withPr("pr_open", 41);
    const e = t.prEvent(41, true);

    await t.stub.handlePrEvent(pid, e);
    expect(await getItem(db, item.id)).toMatchObject({ state: "merged" });
    expect(t.bodies(item)).toEqual([`PR merged: ${url}`]);
    expect(t.tickets.statusOf.get(item.externalId)).toBe("s-done");
    // Nothing left open: no check is armed.
    expect(await t.alarmAt()).toBeNull();

    await t.stub.handlePrEvent(pid, e);
    await t.stub.handlePrEvent(pid, t.prEvent(41, true));
    expect(t.bodies(item)).toEqual([`PR merged: ${url}`]);
    // The webhook asked GitHub nothing.
    expect(t.looked).toEqual([]);
  });

  test("Retry clears pr_closed attention", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const { item, url } = await t.withPr("pr_open", 51);

    await t.stub.handlePrEvent(pid, t.prEvent(51, false));
    const closed = (await getItem(db, item.id)) as Item;
    expect(closed.state).toBe("pr_open");
    expect(await itemAttention(db, closed)).toBe("pr_closed");
    expect(t.bodies(item)).toEqual([`PR closed without merging: ${url}. Needs a decision in the factory.`]);
    expect(t.tickets.tickets.find((x) => x.externalId === item.externalId)?.labels).toContain("phil-failed");

    // Reopened since: Retry asks GitHub before trusting the recorded close, and a second build is refused.
    t.prs.set(51, { state: "open", merged: false });
    expect(await t.stub.retryBuild(pid, item.id, null)).toMatchObject({ ok: false, status: 409 });
    expect(await t.runsOf(item.id)).toHaveLength(1);
    // GitHub can't be reached: the recorded close is taken as it is.
    t.prs.delete(51);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await t.stub.retryBuild(pid, item.id, null)).toEqual({ ok: true });
    } finally {
      logged.mockRestore();
    }
    expect(t.looked).toEqual([51, 51]);
    const retried = (await getItem(db, item.id)) as Item;
    expect(await itemAttention(db, retried)).toBeNull();
    // Even once the new attempt's PR is open, the old close no longer counts.
    await setItem(db, item.id, { state: "pr_open" });
    expect(await itemAttention(db, (await getItem(db, item.id)) as Item)).toBeNull();
  });

  test("a mention on a merged item says the work is done and starts nothing", async () => {
    const t = await setup();
    const item = await t.existing("merged", { path: "full" });
    t.script.intents.push("pick_up");

    await t.send(t.mention(item.externalId, "@phil pick_up"));

    expect(t.adapter.posted.map((p) => p.body)).toEqual([retryComment(item)]);
    expect(retryComment(item)).not.toMatch(/Retry/);
    expect(await t.item(item.externalId)).toMatchObject({ state: "merged", pendingSince: null });
  });

  // ---------- Stop work ----------

  // The item's queued ticket updates, with the stop's id (a random UUID) written as `*`.
  const stopRows = (itemId: string) =>
    db
      .all<{ idempotency_key: string; kind: string; payload_json: string; status: string }>(
        "SELECT idempotency_key, kind, payload_json, status FROM ticket_updates WHERE item_id = ? ORDER BY seq",
        [itemId],
      )
      .then((rows) => rows.map((r) => [r.idempotency_key.replace(/:stop:[^:]+:/, ":stop:*:"), r.kind, JSON.parse(r.payload_json), r.status]));
  const ticketOf = (t: Awaited<ReturnType<typeof prSetup>>, item: Item) => t.tickets.tickets.find((x) => x.externalId === item.externalId) as Ticket;
  // An item of the sync project, building: queued from ready and started by a fake run agent.
  const buildingItem = async (t: Awaited<ReturnType<typeof prSetup>>) => {
    const item = await t.syncItem();
    ticketOf(t, item).labels = ["phil", "phil-building"];
    await setItem(db, item.id, { state: "ready" });
    await t.stub.requestBuild(t.project.id, item.id);
    expect(await getItem(db, item.id)).toMatchObject({ state: "building" });
    return (await getItem(db, item.id)) as Item;
  };

  test("stopping a building item ends its run, drops the item and enqueues the chosen status, label removals incl. phil, and the reason", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const item = await buildingItem(t);
    await setItem(db, item.id, { ticketStatusBefore: "s-todo", lastWrittenStatus: "s-prog" });
    const reason = "Taking this over in my own session. @bob fixes #12";

    expect(await t.stub.stopWork(pid, item.id, { reason, statusId: "s-backlog", keepInQueue: false })).toEqual({ ok: true });

    expect(t.runs.of("stop").map((c) => c.args)).toEqual([["user"]]);
    expect(await getItem(db, item.id)).toMatchObject({
      state: "dropped",
      ticketStatusBefore: null,
      pendingSince: null,
      buildQueuedAt: null,
      // Recorded by the delivery that wrote it.
      lastWrittenStatus: "s-backlog",
    });
    const stopped = (await listEvents(db, item.id)).find((e) => e.kind === "work_stopped");
    expect(stopped?.detail).toEqual({ by: "user", statusId: "s-backlog", keepInQueue: false });
    // Delivered at once: the status is written whatever the ticket's status (no compare-and-set), the
    // labels go, and the reason is posted as written.
    expect(await stopRows(item.id)).toEqual([
      [`item:${item.id}:stop:*:status`, "status", { step: "chosen", statusId: "s-backlog" }, "delivered"],
      [`item:${item.id}:stop:*:unlabel:phil-building`, "remove_label", { label: "phil-building" }, "delivered"],
      [`item:${item.id}:stop:*:unlabel:phil-pr`, "remove_label", { label: "phil-pr" }, "delivered"],
      [`item:${item.id}:stop:*:unlabel:phil-failed`, "remove_label", { label: "phil-failed" }, "delivered"],
      [`item:${item.id}:stop:*:unlabel:phil`, "remove_label", { label: "phil" }, "delivered"],
      [`item:${item.id}:stop:*:comment`, "comment", { body: reason }, "delivered"],
    ]);
    expect(t.tickets.statusOf.get(item.externalId)).toBe("s-backlog");
    expect(ticketOf(t, item).labels).toEqual([]);
    expect(t.bodies(item)).toEqual([reason]);
  });

  test("Keep it in Phil's queue leaves the phil label and the item stopped, and Retry builds again", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const item = await buildingItem(t);

    expect(await t.stub.stopWork(pid, item.id, { reason: "Not now", statusId: "s-todo", keepInQueue: true })).toEqual({ ok: true });

    expect(await getItem(db, item.id)).toMatchObject({ state: "stopped", buildQueuedAt: null });
    expect((await stopRows(item.id)).map(([key]) => key)).toEqual([
      `item:${item.id}:stop:*:status`,
      `item:${item.id}:stop:*:unlabel:phil-building`,
      `item:${item.id}:stop:*:unlabel:phil-pr`,
      `item:${item.id}:stop:*:unlabel:phil-failed`,
      `item:${item.id}:stop:*:comment`,
    ]);
    expect(ticketOf(t, item).labels).toEqual(["phil"]);
    expect(t.tickets.statusOf.get(item.externalId)).toBe("s-todo");

    expect(await t.stub.retryBuild(pid, item.id, null)).toEqual({ ok: true });
    expect((await t.runsOf(item.id)).map((r) => [r.attempt, r.status])).toEqual([
      [1, "stopped"],
      [2, "running"],
    ]);
  });

  test("stopping a triaging item with no run skips the run and still comments, sets the status and drops it", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const item = await t.syncItem();
    await setItem(db, item.id, { state: "checking", pendingSince: t.clock.t });

    expect(await t.stub.stopWork(pid, item.id, { reason: "Duplicate of HHA-7", statusId: "s-cancel", keepInQueue: false })).toEqual({ ok: true });

    expect(t.runs.calls).toEqual([]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped", pendingSince: null });
    expect(t.tickets.statusOf.get(item.externalId)).toBe("s-cancel");
    expect(t.bodies(item)).toEqual(["Duplicate of HHA-7"]);
    // Nothing is left to run for it.
    t.advance(COALESCE_MS);
    await t.alarm();
    expect(t.calls.triage).toBe(0);
  });

  test("a stop by a ticket move writes no status and records the ticket's new status as Phil's own", async () => {
    const t = await prSetup();
    const item = await buildingItem(t);
    const comment = "Stopped because the ticket was moved to Backlog. Retry in the factory to restart.";

    const result = await runInDurableObject(t.stub, (agent: ProjectAgent) =>
      builds.stopWork((agent as unknown as { builds(): builds.BuildDeps }).builds(), t.project.id, item.id, {
        stopId: "delivery-1",
        comment,
        statusId: "s-backlog",
        writeStatus: false,
        keepInQueue: true,
        by: "ticket",
      }),
    );

    expect(result).toEqual({ ok: true });
    expect(await getItem(db, item.id)).toMatchObject({ state: "stopped", lastWrittenStatus: "s-backlog" });
    expect((await stopRows(item.id)).map(([key]) => key)).toEqual([
      `item:${item.id}:stop:*:unlabel:phil-building`,
      `item:${item.id}:stop:*:unlabel:phil-pr`,
      `item:${item.id}:stop:*:unlabel:phil-failed`,
      `item:${item.id}:stop:*:comment`,
    ]);
    expect(t.tickets.statusSets).toEqual([]);
    expect(t.bodies(item)).toEqual([comment]);
    expect((await listEvents(db, item.id)).find((e) => e.kind === "work_stopped")?.detail).toEqual({ by: "ticket", statusId: "s-backlog", keepInQueue: true });
  });

  test("stopping a pr_open item leaves the PR alone", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const { item, run } = await t.withPr("pr_open", 61);

    expect(await t.stub.stopWork(pid, item.id, { reason: "Reworking it by hand", statusId: "s-prog", keepInQueue: false })).toEqual({ ok: true });

    expect(t.runs.calls).toEqual([]);
    expect(t.looked).toEqual([]);
    expect(await getRun(db, run.id)).toMatchObject({ status: "pr_open", prState: "open", prNumber: 61 });
    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped" });
    expect(t.bodies(item)).toEqual(["Reworking it by hand"]);
  });

  test("a stopped item that never built is retried through triage", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const item = await t.syncItem();
    await setItem(db, item.id, { state: "waiting" });
    expect(await t.stub.stopWork(pid, item.id, { reason: "Later", statusId: null, keepInQueue: true })).toEqual({ ok: true });
    expect(await getItem(db, item.id)).toMatchObject({ state: "stopped" });
    // No status was chosen: none is written.
    expect(t.tickets.statusSets).toEqual([]);

    expect(await t.stub.retryBuild(pid, item.id, "Use the cart page")).toEqual({ ok: true });

    expect(await getItem(db, item.id)).toMatchObject({ state: "checking", pendingSince: t.clock.t, buildQueuedAt: null });
    expect(await t.runsOf(item.id)).toEqual([]);
    expect(await t.kinds(item.id)).toEqual(expect.arrayContaining(["retry_requested", "revived"]));
    expect((await listEvents(db, item.id)).find((e) => e.kind === "retry_requested")?.detail).toEqual({ note: "Use the cart page" });
    expect(t.bodies(item)).toEqual(["Later", "Retrying."]);
    // The note waits through triage: a pump meanwhile keeps it.
    await t.stub.pumpBuilds(pid);
    // Triage runs it again, and a ready item builds, with the note as its first nudge.
    t.advance(COALESCE_MS);
    await t.alarm();
    expect(t.calls.triage).toBe(1);
    expect((await t.runsOf(item.id)).map((r) => r.attempt)).toEqual([1]);
    expect(t.runs.of("nudge").map((c) => c.args)).toEqual([["Use the cart page", "user"]]);
  });

  test("Retry on an item stopped with its PR open is refused while the PR is open, allowed once it closed, refused once merged", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const keep = { reason: "Pausing this", statusId: null, keepInQueue: true };
    const open = await t.withPr("pr_open", 71);
    const merged = await t.withPr("pr_open", 72);
    expect(await t.stub.stopWork(pid, open.item.id, keep)).toEqual({ ok: true });
    expect(await t.stub.stopWork(pid, merged.item.id, keep)).toEqual({ ok: true });

    // Open on GitHub: a new attempt would open a second PR for the ticket.
    expect(await t.stub.retryBuild(pid, open.item.id, null)).toMatchObject({ ok: false, status: 409 });
    expect(t.looked).toEqual([71]);
    t.prs.set(71, { state: "closed", merged: false });
    expect(await t.stub.retryBuild(pid, open.item.id, null)).toEqual({ ok: true });
    expect((await t.runsOf(open.item.id)).map((r) => r.attempt)).toEqual([1, 2]);

    // Merged, as recorded (the webhook): refused without asking GitHub, and nothing is rebuilt.
    await t.stub.handlePrEvent(pid, t.prEvent(72, true));
    expect(await getItem(db, merged.item.id)).toMatchObject({ state: "stopped" });
    expect(await t.stub.retryBuild(pid, merged.item.id, null)).toMatchObject({ ok: false, status: 409 });
    expect(t.looked).toEqual([71, 71]);
    expect(await t.runsOf(merged.item.id)).toHaveLength(1);
  });

  test("a status that isn't one of the ticket's is refused with 409; unreadable statuses are 502", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const item = await t.syncItem();
    await setItem(db, item.id, { state: "waiting" });

    t.tickets.failNext("listStatuses");
    expect(await t.stub.stopWork(pid, item.id, { reason: "x", statusId: "s-todo", keepInQueue: false })).toMatchObject({ ok: false, status: 502 });
    expect(await t.stub.stopWork(pid, item.id, { reason: "x", statusId: "s-elsewhere", keepInQueue: false })).toEqual({
      ok: false,
      status: 409,
      error: "That isn't one of this ticket's statuses",
    });
    expect(await getItem(db, item.id)).toMatchObject({ state: "waiting" });
    expect(await stopRows(item.id)).toEqual([]);

    // A dropped or merged item isn't being worked on; nor is an unknown item found.
    await setItem(db, item.id, { state: "dropped" });
    expect(await t.stub.stopWork(pid, item.id, { reason: "x", statusId: null, keepInQueue: false })).toEqual({
      ok: false,
      status: 409,
      error: "Only an item Phil is working on can be stopped",
    });
    expect(await t.stub.stopWork(pid, crypto.randomUUID(), { reason: "x", statusId: null, keepInQueue: false })).toMatchObject({ ok: false, status: 404 });
  });

  test("ticket-statuses defaults to the status before Phil started, else the current one", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const before = await t.syncItem();
    await setItem(db, before.id, { state: "building", ticketStatusBefore: "s-todo" });
    t.tickets.statusOf.set(before.externalId, "s-prog");
    const fresh = await t.syncItem();
    t.tickets.statusOf.set(fresh.externalId, "s-backlog");

    expect(await t.stub.ticketStatusOptions(pid, before.id)).toEqual({ statuses: LINEAR_STATUSES, defaultStatusId: "s-todo" });
    expect(await t.stub.ticketStatusOptions(pid, fresh.id)).toEqual({ statuses: LINEAR_STATUSES, defaultStatusId: "s-backlog" });

    t.tickets.failNext("getStatus");
    expect(await t.stub.ticketStatusOptions(pid, fresh.id)).toEqual({ error: "Phil couldn't read this ticket's statuses. Try again." });
  });

  // ---------- Changes on the ticket while Phil works ----------

  const STATUS = Object.fromEntries(LINEAR_STATUSES.map((s) => [s.id, s]));
  const CLOSED_COMMENT = "Stopped because the ticket was closed.";
  // A Linear move of the item's ticket to a status of LINEAR_STATUSES.
  const moveTo = (t: Awaited<ReturnType<typeof prSetup>>, item: Item, statusId: string, extra: Partial<TicketEvent> = {}) =>
    t.event("moved", item.externalId, { status: STATUS[statusId], ...extra });
  const closeTo = (t: Awaited<ReturnType<typeof prSetup>>, item: Item, statusId: string | null) =>
    t.event("closed", item.externalId, statusId ? { status: STATUS[statusId] } : {});
  // What a closed, deleted or unlabelled ticket hears: Phil's step labels go, then the comment.
  const endedRows = (item: Item, deliveryId: string, comment: string) => [
    [`event:${deliveryId}:unlabel:phil-building`, "remove_label", { label: "phil-building" }, "delivered"],
    [`event:${deliveryId}:unlabel:phil-pr`, "remove_label", { label: "phil-pr" }, "delivered"],
    [`event:${deliveryId}:comment`, "comment", { body: comment }, "delivered"],
  ];
  const ignoredMoves = async (itemId: string) =>
    (await listEvents(db, itemId)).filter((e) => e.kind === "ticket_move_ignored").map((e) => e.detail);

  test("closing a building ticket stops, drops and comments Stopped because the ticket was closed.", async () => {
    const t = await prSetup();
    const item = await buildingItem(t);
    const e = closeTo(t, item, "s-done");

    await t.send(e);

    expect(t.runs.of("stop").map((c) => c.args)).toEqual([["closed"]]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped", buildQueuedAt: null, pendingSince: null });
    expect((await listEvents(db, item.id)).filter((x) => x.kind === "work_stopped" || x.kind === "dropped").map((x) => [x.kind, x.detail])).toEqual([
      ["work_stopped", { by: "ticket", statusId: null, keepInQueue: false }],
      ["dropped", { reason: "closed" }],
    ]);
    expect(await stopRows(item.id)).toEqual(endedRows(item, e.deliveryId, CLOSED_COMMENT));
    expect(ticketOf(t, item).labels).toEqual(["phil"]);
    expect(t.bodies(item)).toEqual([CLOSED_COMMENT]);
    expect(t.tickets.statusSets).toEqual([]);

    // A redelivery changes nothing.
    await t.send(e);
    expect(t.bodies(item)).toEqual([CLOSED_COMMENT]);
  });

  test("a deleted ticket stops and drops with nothing enqueued, and its pending updates are set aside without an email", async () => {
    const t = await prSetup();
    const sent: unknown[] = [];
    await runInDurableObject(t.stub, (agent: ProjectAgent) => {
      agent.hooks = { ...agent.hooks, notify: async (n) => sent.push(n) };
    });
    const item = await buildingItem(t);
    // An update still waiting for its turn.
    await enqueueTicketUpdates(db, item, [{ key: `later-${item.id}`, kind: "comment", body: "Started building." }], t.clock.t + 60 * MINUTE);

    await t.send(t.event("deleted", item.externalId));

    expect(t.runs.of("stop").map((c) => c.args)).toEqual([["closed"]]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped", buildQueuedAt: null });
    expect((await listEvents(db, item.id)).find((x) => x.kind === "dropped")?.detail).toEqual({ reason: "deleted" });
    expect(await stopRows(item.id)).toEqual([[`later-${item.id}`, "comment", { body: "Started building." }, "superseded"]]);
    t.advance(24 * 60 * MINUTE);
    await t.alarm();
    expect(t.bodies(item)).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("removing phil stops, drops and comments", async () => {
    const t = await prSetup();
    const item = await buildingItem(t);
    ticketOf(t, item).labels = ["phil-building"];
    const e = t.event("unlabeled", item.externalId, { label: "phil" });

    await t.send(e);

    expect(t.runs.of("stop").map((c) => c.args)).toEqual([["unlabeled"]]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped" });
    expect((await listEvents(db, item.id)).find((x) => x.kind === "dropped")?.detail).toEqual({ reason: "unlabeled" });
    expect(await stopRows(item.id)).toEqual(endedRows(item, e.deliveryId, "Stopped because the phil label was removed."));
    expect(ticketOf(t, item).labels).toEqual([]);
    expect(t.bodies(item)).toEqual(["Stopped because the phil label was removed."]);
  });

  test("a Stop that removes phil, echoed back as an unlabel webhook, posts one comment", async () => {
    const t = await prSetup();
    const item = await buildingItem(t);
    expect(await t.stub.stopWork(t.project.id, item.id, { reason: "Not this one", statusId: null, keepInQueue: false })).toEqual({ ok: true });
    expect(ticketOf(t, item).labels).toEqual([]);

    // The echo of Phil's own label removal, as Phil and as an integration acting for it.
    await t.send(t.event("unlabeled", item.externalId, { label: "phil", actor: { id: "phil-app", isBot: true, isPhil: true, trusted: false } }));
    await t.send(t.event("unlabeled", item.externalId, { label: "phil", actor: { id: "integration", isBot: true, isPhil: false, trusted: false } }));
    await t.send(t.event("unlabeled", item.externalId, { label: "phil" }));

    expect(t.bodies(item)).toEqual(["Not this one"]);
    expect(t.runs.of("stop")).toHaveLength(1);
    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped" });
  });

  test("moving a building ticket back to Todo stops the build, keeps phil and the item retryable, and comments the status", async () => {
    const t = await prSetup();
    const item = await buildingItem(t);
    const comment = "Stopped because the ticket was moved to Todo. Retry in the factory to restart.";

    await t.send(moveTo(t, item, "s-todo"));

    expect(t.runs.of("stop").map((c) => c.args)).toEqual([["user"]]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "stopped", lastWrittenStatus: "s-todo", buildQueuedAt: null });
    expect((await listEvents(db, item.id)).find((x) => x.kind === "work_stopped")?.detail).toEqual({ by: "ticket", statusId: "s-todo", keepInQueue: true });
    expect(await stopRows(item.id)).toEqual([
      [`item:${item.id}:stop:*:unlabel:phil-building`, "remove_label", { label: "phil-building" }, "delivered"],
      [`item:${item.id}:stop:*:unlabel:phil-pr`, "remove_label", { label: "phil-pr" }, "delivered"],
      [`item:${item.id}:stop:*:unlabel:phil-failed`, "remove_label", { label: "phil-failed" }, "delivered"],
      [`item:${item.id}:stop:*:comment`, "comment", { body: comment }, "delivered"],
    ]);
    expect(ticketOf(t, item).labels).toEqual(["phil"]);
    expect(t.tickets.statusSets).toEqual([]);
    expect(t.bodies(item)).toEqual([comment]);

    expect(await t.stub.retryBuild(t.project.id, item.id, null)).toEqual({ ok: true });
    expect((await t.runsOf(item.id)).map((r) => [r.attempt, r.status])).toEqual([
      [1, "stopped"],
      [2, "running"],
    ]);
  });

  test("a move made by an integration while building is ignored", async () => {
    const t = await prSetup();
    const item = await buildingItem(t);

    // An integration (Linear's GitHub integration, say): not a trusted person, and a bot.
    await t.send(moveTo(t, item, "s-todo", { actor: { id: "integration", isBot: true, isPhil: false, trusted: false } }));
    await t.send(moveTo(t, item, "s-backlog", { actor: { id: "integration", isBot: true, isPhil: false, trusted: true } }));

    expect(t.runs.of("stop")).toEqual([]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "building" });
    expect(await t.kinds(item.id)).toContain("untrusted_event");
    expect(await ignoredMoves(item.id)).toEqual([{ statusId: "s-backlog", reason: "bot" }]);
    expect(await stopRows(item.id)).toEqual([]);
    expect(t.bodies(item)).toEqual([]);
  });

  test("a move to the status Phil last wrote, or to the step's mapped status, is ignored", async () => {
    const t = await prSetup();
    const item = await buildingItem(t);
    await setItem(db, item.id, { lastWrittenStatus: "s-rev" });

    // The team's statuses can't be read: Phil can't tell, so it leaves the build alone.
    t.tickets.failNext("listStatuses");
    await t.send(moveTo(t, item, "s-backlog"));
    // Phil's own write, echoed back.
    await t.send(moveTo(t, item, "s-prog", { actor: { id: "phil-app", isBot: true, isPhil: true, trusted: false } }));
    await t.send(moveTo(t, item, "s-rev"));
    // The default mapping's "starts building" status.
    await t.send(moveTo(t, item, "s-prog"));

    expect(t.runs.of("stop")).toEqual([]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "building" });
    expect(await ignoredMoves(item.id)).toEqual([
      { statusId: "s-backlog", reason: "statuses_unreadable" },
      { statusId: "s-rev", reason: "last_written" },
      { statusId: "s-prog", reason: "mapped" },
    ]);
    expect(t.bodies(item)).toEqual([]);
  });

  test("a pr_open ticket moved to another started state is ignored", async () => {
    const t = await prSetup();
    const { item, run } = await t.withPr("pr_open", 81);

    await t.send(moveTo(t, item, "s-prog"));
    await t.send(moveTo(t, item, "s-rev"));
    expect(await getItem(db, item.id)).toMatchObject({ state: "pr_open" });
    expect(await ignoredMoves(item.id)).toEqual([
      { statusId: "s-prog", reason: "pr_open_started" },
      { statusId: "s-rev", reason: "pr_open_started" },
    ]);
    expect(t.bodies(item)).toEqual([]);

    // Back to the backlog is Andrew stopping the work: the PR is left alone.
    await t.send(moveTo(t, item, "s-backlog"));
    expect(await getItem(db, item.id)).toMatchObject({ state: "stopped", lastWrittenStatus: "s-backlog" });
    expect(await getRun(db, run.id)).toMatchObject({ status: "pr_open", prState: "open" });
    expect(t.bodies(item)).toEqual(["Stopped because the ticket was moved to Backlog. Retry in the factory to restart."]);
    expect(t.looked).toEqual([]);
  });

  test("a pr_open ticket moved to Done with its PR merged goes through the merge, not a stop", async () => {
    const t = await prSetup();
    const { item, run, url } = await t.withPr("pr_open", 82);
    t.prs.set(82, { state: "closed", merged: true });

    await t.send(closeTo(t, item, "s-done"));

    expect(t.looked).toEqual([82]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "merged" });
    expect(await getRun(db, run.id)).toMatchObject({ prState: "merged" });
    expect(await t.kinds(item.id)).not.toContain("work_stopped");
    expect(t.bodies(item)).toEqual([`PR merged: ${url}`]);
  });

  test("a pr_open ticket moved to Done with its PR open is stopped and dropped", async () => {
    const t = await prSetup();
    const done = await t.withPr("pr_open", 83);
    // GitHub's close carries no status: it counts as completed.
    const closed = await t.withPr("pr_open", 86);
    const e = closeTo(t, done.item, "s-done");

    await t.send(e);
    await t.send(closeTo(t, closed.item, null));

    expect(t.looked).toEqual([83, 86]);
    expect(t.runs.calls).toEqual([]);
    expect(await getItem(db, done.item.id)).toMatchObject({ state: "dropped" });
    expect(await getItem(db, closed.item.id)).toMatchObject({ state: "dropped" });
    expect(await getRun(db, done.run.id)).toMatchObject({ status: "pr_open", prState: "open" });
    expect(await stopRows(done.item.id)).toEqual(endedRows(done.item, e.deliveryId, CLOSED_COMMENT));
    expect(t.bodies(closed.item)).toEqual([CLOSED_COMMENT]);
  });

  test("a pr_open ticket moved to Canceled is dropped without asking GitHub", async () => {
    const t = await prSetup();
    const { item } = await t.withPr("pr_open", 84);

    await t.send(closeTo(t, item, "s-cancel"));

    expect(t.looked).toEqual([]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped" });
    expect(t.bodies(item)).toEqual([CLOSED_COMMENT]);
  });

  test("GitHub unreachable on a Done move is settled by the next safety check", async () => {
    const t = await prSetup();
    const { item } = await t.withPr("pr_open", 85);
    t.prs.delete(85);

    await t.send(closeTo(t, item, "s-done"));

    expect(await getItem(db, item.id)).toMatchObject({ state: "pr_open" });
    expect((await listEvents(db, item.id)).find((x) => x.kind === "pr_check_failed")?.detail).toMatchObject({ prNumber: 85 });
    expect(t.bodies(item)).toEqual([]);
    expect(await t.alarmAt()).toBe(t.clock.t + 15 * MINUTE);

    // Reachable again, the PR still open: the close stands, as if GitHub had answered at once.
    t.prs.set(85, { state: "open", merged: false });
    t.advance(15 * MINUTE);
    await t.alarm();
    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped" });
    expect(t.bodies(item)).toEqual([CLOSED_COMMENT]);

    // Settled once: the next check only looks at the PR.
    t.advance(15 * MINUTE);
    await t.alarm();
    expect(t.bodies(item)).toEqual([CLOSED_COMMENT]);
    expect(await t.kinds(item.id)).toEqual(expect.not.arrayContaining(["ticket_move_ignored"]));
  });

  test("a closed check that finds the PR merged records the merge, and is forgotten", async () => {
    const t = await prSetup();
    const { item, run, url } = await t.withPr("pr_open", 87);
    t.prs.delete(87);
    await t.send(closeTo(t, item, "s-done"));
    expect(await getItem(db, item.id)).toMatchObject({ state: "pr_open" });

    t.prs.set(87, { state: "closed", merged: true });
    t.advance(15 * MINUTE);
    await t.alarm();

    expect(await getItem(db, item.id)).toMatchObject({ state: "merged" });
    expect(await getRun(db, run.id)).toMatchObject({ prState: "merged" });
    expect(await t.kinds(item.id)).not.toContain("work_stopped");
    expect(t.bodies(item)).toEqual([`PR merged: ${url}`]);
    const checks = await runInDurableObject(t.stub, (_a: ProjectAgent, state) => state.storage.list({ prefix: "closedCheck:" }));
    expect(checks.size).toBe(0);
    // Nothing is left open or to settle: the check stops.
    expect(await t.alarmAt()).toBeNull();
  });

  test.each(["reopened", "moved"] as const)("a ticket %s after a close GitHub couldn't settle forgets the close", async (kind) => {
    const t = await prSetup();
    const n = kind === "reopened" ? 88 : 89;
    const { item } = await t.withPr("pr_open", n);
    t.prs.delete(n);
    await t.send(closeTo(t, item, "s-done"));
    expect(await getItem(db, item.id)).toMatchObject({ state: "pr_open" });

    // Reopened (or moved back to In Review) while GitHub was down.
    await t.send(kind === "reopened" ? t.event("reopened", item.externalId) : moveTo(t, item, "s-rev"));
    t.prs.set(n, { state: "open", merged: false });
    t.advance(15 * MINUTE);
    await t.alarm();

    expect(await getItem(db, item.id)).toMatchObject({ state: "pr_open" });
    expect(await t.kinds(item.id)).not.toContain("work_stopped");
    expect(t.bodies(item)).toEqual([]);
  });

  test("a paused project still runs the PR safety check and re-arms it", async () => {
    const t = await prSetup();
    const pid = t.project.id;
    const { item, url } = await t.withPr("pr_open", 94);
    await t.stub.setPaused(pid, true);
    await t.stub.deliverTicketUpdates(pid);
    expect(await t.alarmAt()).toBe(t.clock.t + 15 * MINUTE);

    t.advance(15 * MINUTE);
    await t.alarm();
    expect(t.looked).toEqual([94]);
    expect(await t.alarmAt()).toBe(t.clock.t + 15 * MINUTE);

    t.prs.set(94, { state: "closed", merged: true });
    t.advance(15 * MINUTE);
    await t.alarm();
    expect(t.looked).toEqual([94, 94]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "merged" });
    expect(t.bodies(item)).toEqual([`PR merged: ${url}`]);
    expect(await t.alarmAt()).toBeNull();
  });

  test("moves of a triaging item are ignored; closing it still drops it with a comment", async () => {
    const t = await prSetup();
    const item = await t.syncItem();
    await setItem(db, item.id, { state: "checking", pendingSince: t.clock.t });

    await t.send(moveTo(t, item, "s-backlog"));
    expect(await getItem(db, item.id)).toMatchObject({ state: "checking" });
    expect(await stopRows(item.id)).toEqual([]);

    await t.send(closeTo(t, item, "s-cancel"));
    expect(t.runs.calls).toEqual([]);
    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped", pendingSince: null });
    expect(t.bodies(item)).toEqual([CLOSED_COMMENT]);
  });

  // Linear's GitHub integration moves the ticket to Done once the PR merges, after the PR webhook.
  const integration = { id: "linear-github", isBot: true, isPhil: false, trusted: false };
  test.each([
    ["closed", 91],
    ["unlabeled", 92],
    ["deleted", 93],
  ] as const)("a merged item stays merged when its ticket is then %s, and labelling it again rebuilds nothing", async (kind, n) => {
    const t = await prSetup();
    const { item, url } = await t.withPr("pr_open", n);
    await t.stub.handlePrEvent(t.project.id, t.prEvent(n, true));
    expect(await getItem(db, item.id)).toMatchObject({ state: "merged" });
    ticketOf(t, item).labels = [];

    const e =
      kind === "closed"
        ? t.event("closed", item.externalId, { status: STATUS["s-done"], actor: integration })
        : kind === "unlabeled"
          ? t.event("unlabeled", item.externalId, { label: "phil", actor: integration })
          : t.event("deleted", item.externalId, { actor: integration });
    await t.send(e);

    expect(await getItem(db, item.id)).toMatchObject({ state: "merged" });
    expect(await t.kinds(item.id)).not.toContain("dropped");
    expect(t.bodies(item)).toEqual([`PR merged: ${url}`]);

    // Reopened with phil again: the merged work isn't built again.
    ticketOf(t, item).labels = ["phil"];
    await t.send(t.event("reopened", item.externalId));
    await t.send(t.event("labeled", item.externalId, { label: "phil" }));
    expect(await getItem(db, item.id)).toMatchObject({ state: "merged" });
  });

  // A building item whose "starts building" status row is held up by an outage (backed off once).
  const heldUpBuilding = async (t: Awaited<ReturnType<typeof prSetup>>) => {
    const item = await buildingItem(t);
    await enqueueTicketUpdates(db, item, [{ key: `run:held-${item.id}:start:status`, kind: "status", step: "building" }], t.clock.t);
    t.tickets.failNext("getStatus");
    await t.stub.deliverTicketUpdates(t.project.id);
    expect((await stopRows(item.id))[0]).toEqual([`run:held-${item.id}:start:status`, "status", { step: "building" }, "pending"]);
    return item;
  };

  test("a building status held up by an outage is not written after the ticket closed", async () => {
    const t = await prSetup();
    const item = await heldUpBuilding(t);

    await t.send(closeTo(t, item, "s-cancel"));
    t.advance(60 * MINUTE);
    await t.alarm();

    expect(await getItem(db, item.id)).toMatchObject({ state: "dropped" });
    expect((await stopRows(item.id))[0][3]).toBe("superseded");
    expect(t.tickets.statusSets).toEqual([]);
    expect(t.bodies(item)).toEqual([CLOSED_COMMENT]);
  });

  test("a building status held up by an outage is not written after a Stop that sets no status", async () => {
    const t = await prSetup();
    const item = await heldUpBuilding(t);

    expect(await t.stub.stopWork(t.project.id, item.id, KEEP_STOP)).toEqual({ ok: true });
    t.advance(60 * MINUTE);
    await t.alarm();

    expect(await getItem(db, item.id)).toMatchObject({ state: "stopped" });
    expect((await stopRows(item.id))[0][3]).toBe("superseded");
    expect(t.tickets.statusSets).toEqual([]);
    expect(t.bodies(item)).toEqual([KEEP_STOP.reason]);
  });
});

describe("adapterFor", () => {
  test("builds a GitHub adapter for the project's repo without calling the network", async () => {
    const project = { sourceKind: "github", sourceRef: "acme/shop" } as Project;
    const adapter = await adapterFor(env as unknown as Env, project);
    expect(typeof adapter.getTicket).toBe("function");
    await expect(adapterFor(env as unknown as Env, { ...project, sourceRef: "not a repo" })).rejects.toThrow("invalid repo");
  });
});
