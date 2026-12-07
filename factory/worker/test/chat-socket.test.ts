import { applyD1Migrations, runDurableObjectAlarm, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test } from "vitest";
import { retryComment } from "../src/comments";
import { createChat, createProject, createRun, getItemByExternal, insertAttachment, listEvents, setItem, updateRun, upsertItem } from "../src/db/repo";
import { d1Sql } from "../src/db/sql";
import { readiness } from "../src/judge/judge";
import { COALESCE_MS, type ProjectAgent } from "../src/project-agent";
import type { ProjectSettings } from "../src/db/repo";
import type { PlanningOptions, Ticket, TicketAdapter, TicketChanges } from "../src/tickets/types";
import { type Scripted, ScriptedChatModel } from "./support/fake-chat-model";
import { fakeLedger } from "./support/fake-ledger";
import { idleRunAgents } from "./support/idle-run-agent";

const db = d1Sql(env.DB);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

function ticket(n: number): Ticket {
  return {
    externalId: `id-${n}`,
    externalKey: `#${n}`,
    url: `https://github.com/acme/shop/issues/${n}`,
    title: `Ticket ${n}`,
    body: `Body of ticket ${n}.`,
    labels: [],
    state: "open",
    author: "alice",
    comments: [],
    planning: { status: null, priority: null, estimate: null, dueDate: null, project: null, milestone: null, cycle: null, updatedAt: "" },
  };
}

class FakeAdapter implements TicketAdapter {
  search: Ticket[] = [];
  readonly created: { title: string; body: string; labels: string[] }[] = [];
  readonly posted: { externalId: string; body: string; id: string }[] = [];
  readonly labelled: { externalId: string; label: string }[] = [];
  private next = 1;

  async searchTickets(): Promise<Ticket[]> {
    return structuredClone(this.search);
  }
  async recentOpenTickets(): Promise<Ticket[]> {
    return [];
  }
  async createTicket(input: { title: string; body: string; labels: string[] }): Promise<Ticket> {
    this.created.push(input);
    return { ...ticket(900 + this.created.length), title: input.title, body: input.body, labels: input.labels };
  }
  async postComment(externalId: string, body: string): Promise<{ id: string }> {
    const id = `phil-c${this.next++}`;
    this.posted.push({ externalId, body, id });
    return { id };
  }
  async addLabel(externalId: string, label: string): Promise<void> {
    this.labelled.push({ externalId, label });
  }
  // For triage: the matched ticket, `id-<n>`.
  // Tickets closed since the chat looked them up.
  closed: string[] = [];
  async getTicket(externalId: string): Promise<Ticket> {
    const found = ticket(Number(externalId.replace("id-", "")));
    return this.closed.includes(externalId) ? { ...found, state: "closed" } : found;
  }
  async removeLabel(): Promise<void> {
    throw new Error("not used");
  }
  // The chat's tools find any `#<n>` key.
  async findTicket(key: string): Promise<Ticket | null> {
    const n = /^#(\d+)$/.exec(key.trim());
    return n ? ticket(Number(n[1])) : null;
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
  async validateChanges(): Promise<void> {}
  readonly updates: { externalId: string; changes: TicketChanges }[] = [];
  async updateTicket(externalId: string, changes: TicketChanges): Promise<Ticket> {
    this.updates.push({ externalId, changes });
    return this.getTicket(externalId);
  }
}

const GOAL = {
  title: "Add a gift-wrap option at checkout",
  objective: "Customers can ask for gift wrap at checkout.",
  acceptanceCriteria: ["A 'Gift wrap' tickbox appears on the checkout page"],
  constraints: ["Gift wrap is free"],
  nonGoals: ["Gift messages"],
};
const SETTLED: Scripted = { args: { settled: true, goal: GOAL } };
const OPEN: Scripted = { args: { settled: false, goal: null } };

type ServerMessage = { type: string; [key: string]: unknown };

async function setup(converse: Scripted[], match: Scripted[] = [], settings: ProjectSettings = {}) {
  const project = await createProject(db, {
    name: "Socket",
    sourceKind: "github",
    sourceRef: `acme/${crypto.randomUUID()}`,
    repo: "acme/shop",
    status: "active",
    specMd: "A tea shop.",
    contextMd: "",
    policyMd: "",
    settings,
  });
  const chat = await createChat(db, project.id);
  const stub = env.PROJECT_AGENT.getByName(project.id);
  const adapter = new FakeAdapter();
  const converseModel = new ScriptedChatModel(converse);
  const matchModel = new ScriptedChatModel(match);
  await runInDurableObject(stub, (agent: ProjectAgent) => {
    agent.hooks = {
      adapter: () => adapter,
      model: async (step) => (step === "match_ticket" ? matchModel : converseModel),
      runAgent: idleRunAgents().stub,
      ledger: fakeLedger().ledger,
    };
  });

  const connect = async () => {
    const res = await stub.fetch(`https://agent.test/chat?projectId=${project.id}`, { headers: { Upgrade: "websocket" } });
    expect(res.status).toBe(101);
    const ws = res.webSocket as WebSocket;
    ws.accept();
    const received: ServerMessage[] = [];
    ws.addEventListener("message", (e) => {
      received.push(JSON.parse(e.data as string) as ServerMessage);
    });
    const send = (message: unknown) => ws.send(typeof message === "string" ? message : JSON.stringify(message));
    // Waits until `count` messages of the type have arrived.
    const waitFor = async (type: string, count = 1): Promise<ServerMessage[]> => {
      for (let i = 0; i < 500; i++) {
        const found = received.filter((m) => m.type === type);
        if (found.length >= count) return found;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out waiting for ${count} ${type}; got ${JSON.stringify(received)}`);
    };
    return { ws, received, send, waitFor };
  };
  const alarmAt = () => runInDurableObject(stub, (_agent: ProjectAgent, state) => state.storage.getAlarm());
  return { project, chat, stub, adapter, converseModel, connect, alarmAt };
}

describe("chat over WebSocket", { timeout: 30_000 }, () => {
  test("tokens stream then a reply arrives", async () => {
    const t = await setup([{ text: "Where should it go: the cart or checkout?" }, OPEN]);
    const c = await t.connect();

    c.send({ type: "user", chatId: t.chat.id, text: "Customers want gift wrap." });
    const [reply] = await c.waitFor("reply");

    expect(reply).toEqual({ type: "reply", text: "Where should it go: the cart or checkout?" });
    const replyAt = c.received.indexOf(reply);
    const tokens = c.received.slice(0, replyAt);
    expect(tokens.length).toBeGreaterThan(1);
    expect(tokens.every((m) => m.type === "token")).toBe(true);
    expect(tokens.map((m) => m.text).join("")).toBe(reply.text);
  });

  test("history after reconnect is rebuilt from the checkpoint", async () => {
    const t = await setup([{ text: "Which page?" }, OPEN]);
    const first = await t.connect();
    first.send({ type: "user", chatId: t.chat.id, text: "Customers want gift wrap." });
    await first.waitFor("reply");
    first.ws.close(1000, "bye");

    const second = await t.connect();
    second.send({ type: "history", chatId: t.chat.id });
    const [history] = await second.waitFor("history");

    expect(history).toEqual({
      type: "history",
      messages: [
        { role: "user", text: "Customers want gift wrap." },
        { role: "assistant", text: "Which page?" },
      ],
    });
  });

  test("a socket closed mid-stream: the reply still completes and appears in history on reconnect", async () => {
    const t = await setup([{ text: "Which page should the gift-wrap tickbox go on?" }, OPEN]);
    const gate = { after: 2, reached: false, open: false };
    t.converseModel.gate = gate;

    const first = await t.connect();
    first.send({ type: "user", chatId: t.chat.id, text: "Customers want gift wrap." });
    await first.waitFor("token", 2);
    expect(gate.reached).toBe(true);
    first.ws.close(1001, "page closed");
    gate.open = true;

    const second = await t.connect();
    second.send({ type: "history", chatId: t.chat.id });
    const [history] = await second.waitFor("history");

    expect(history.messages).toEqual([
      { role: "user", text: "Customers want gift wrap." },
      { role: "assistant", text: "Which page should the gift-wrap tickbox go on?" },
    ]);
    const usage = await db.all<{ step: string }>("SELECT step FROM model_calls WHERE chat_id = ?", [t.chat.id]);
    expect(usage.map((r) => r.step)).toEqual(["converse", "converse"]);
  });

  test("confirm shows the card, then filed hands the item to triage on the agent's schedule", async () => {
    const t = await setup([{ text: "Got it." }, SETTLED], [{ args: { externalId: "id-1", why: "Same work." } }]);
    t.adapter.search = [ticket(1)];
    const c = await t.connect();

    c.send({ type: "user", chatId: t.chat.id, text: "Free gift wrap at checkout, no messages." });
    const [card] = await c.waitFor("confirm");
    expect(card.match).toEqual({
      externalKey: "#1",
      url: "https://github.com/acme/shop/issues/1",
      title: "Ticket 1",
      author: "alice",
      preview: "Body of ticket 1.",
    });
    expect((card.draft as { title: string }).title).toBe(GOAL.title);

    c.send({ type: "confirm", chatId: t.chat.id, choice: "use" });
    const [filed] = await c.waitFor("filed");

    const item = await getItemByExternal(db, t.project.id, "github", "id-1");
    expect(filed).toEqual({ type: "filed", item: { id: item?.id, externalKey: "#1", url: "https://github.com/acme/shop/issues/1" } });
    expect(item?.state).toBe("checking");
    expect(item?.pendingSince).not.toBeNull();
    expect(await t.alarmAt()).not.toBeNull();
    const events = await listEvents(db, item?.id ?? "");
    expect(events.map((e) => e.kind)).toEqual(["comment_posted", "chat_goal", "entered"]);
    expect(events[2].detail).toEqual({ via: "chat" });
    expect(t.adapter.posted).toHaveLength(1);
    expect(t.adapter.labelled).toEqual([{ externalId: "id-1", label: "phil" }]);
  });

  test("after a use hand-off, triage's readiness reads the agreed goal", async () => {
    const t = await setup([{ text: "Got it." }, SETTLED], [{ args: { externalId: "id-1", why: "Same work." } }]);
    t.adapter.search = [ticket(1)];
    const readinessModel = new ScriptedChatModel([{ args: { ready: true, questions: [], missing: [], summary: "Gift wrap at checkout." } }]);
    const clock = { t: Date.now() };
    await runInDurableObject(t.stub, (agent: ProjectAgent) => {
      agent.hooks = {
        ...agent.hooks,
        now: () => clock.t,
        judge: {
          triage: async () => ({ path: "quick", reasons: ["small change"] }),
          readiness: (...args: Parameters<typeof readiness>) => {
            const [deps, ...rest] = args;
            return readiness({ ...deps, model: async () => readinessModel }, ...rest);
          },
        },
      };
    });
    const c = await t.connect();
    c.send({ type: "user", chatId: t.chat.id, text: "Free gift wrap at checkout, no messages." });
    await c.waitFor("confirm");
    c.send({ type: "confirm", chatId: t.chat.id, choice: "use" });
    await c.waitFor("filed");

    clock.t += COALESCE_MS;
    await runDurableObjectAlarm(t.stub);

    expect(readinessModel.prompts).toHaveLength(1);
    const human = readinessModel.prompts[0][1].text;
    expect(human).toContain("Agreed in chat with the project owner:");
    expect(human).toContain("A 'Gift wrap' tickbox appears on the checkout page");
    expect(human.indexOf("Agreed in chat")).toBeLessThan(human.indexOf("<ticket>"));
    // Found ready, it is queued and its build starts.
    expect((await getItemByExternal(db, t.project.id, "github", "id-1"))?.state).toBe("building");
  });

  test("a matched item that is already ready stays ready: no triage pass and no Queued comment", async () => {
    const t = await setup([{ text: "Got it." }, SETTLED], [{ args: { externalId: "id-1", why: "Same work." } }]);
    t.adapter.search = [ticket(1)];
    const { item: existing } = await upsertItem(db, t.project.id, {
      kind: "github",
      externalId: "id-1",
      externalKey: "#1",
      externalUrl: "https://github.com/acme/shop/issues/1",
      title: "Ticket 1",
    });
    await setItem(db, existing.id, { state: "ready", path: "quick" });
    const c = await t.connect();
    c.send({ type: "user", chatId: t.chat.id, text: "Free gift wrap at checkout." });
    await c.waitFor("confirm");

    c.send({ type: "confirm", chatId: t.chat.id, choice: "use" });
    const [filed] = await c.waitFor("filed");

    expect(filed).toEqual({ type: "filed", item: { id: existing.id, externalKey: "#1", url: "https://github.com/acme/shop/issues/1" } });
    const item = await getItemByExternal(db, t.project.id, "github", "id-1");
    expect(item?.state).toBe("ready");
    expect(item?.pendingSince).toBeNull();
    expect(await t.alarmAt()).toBeNull();
    expect(t.adapter.posted).toHaveLength(1);
    expect(t.adapter.posted[0].body).toMatch(/^Agreed in chat with the project owner:/);
    expect(t.adapter.posted.some((p) => p.body.startsWith("Queued"))).toBe(false);
    expect((await listEvents(db, existing.id)).map((e) => e.kind)).toEqual(["comment_posted", "chat_goal"]);
  });

  describe("a goal agreed for an item past ready", () => {
    // Ticket #1 already has an item in `state`; the chat agrees a goal and the user taps Use.
    async function fileOnto(state: "building" | "pr_open" | "failed" | "stopped") {
      const t = await setup([{ text: "Got it." }, SETTLED], [{ args: { externalId: "id-1", why: "Same work." } }]);
      t.adapter.search = [ticket(1)];
      const { item } = await upsertItem(db, t.project.id, {
        kind: "github",
        externalId: "id-1",
        externalKey: "#1",
        externalUrl: "https://github.com/acme/shop/issues/1",
        title: "Ticket 1",
      });
      await setItem(db, item.id, { state, path: "quick" });
      const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: null });
      if (state !== "building") await updateRun(db, run.id, { status: state, endedAt: Date.now() });
      const nudges: { runId: string; text: string; from: string }[] = [];
      await runInDurableObject(t.stub, (agent: ProjectAgent) => {
        const idle = idleRunAgents().stub;
        agent.hooks = {
          ...agent.hooks,
          runAgent: (runId) => ({
            ...idle(runId),
            async nudge(text: string, from: "user" | "ticket") {
              nudges.push({ runId, text, from });
              return { ok: true } as const;
            },
          }),
        };
      });
      const c = await t.connect();
      c.send({ type: "user", chatId: t.chat.id, text: "Free gift wrap at checkout." });
      await c.waitFor("confirm");
      c.send({ type: "confirm", chatId: t.chat.id, choice: "use" });
      await c.waitFor("filed");
      const [reply] = await c.waitFor("reply", 2).then((r) => r.slice(1));
      return { t, item, run, nudges, reply, after: await getItemByExternal(db, t.project.id, "github", "id-1") };
    }

    test("building: the goal goes to the build as a nudge from the user, and the chat says so", async () => {
      const { item, run, nudges, reply, after } = await fileOnto("building");
      expect(nudges).toHaveLength(1);
      expect(nudges[0]).toMatchObject({ runId: run.id, from: "user" });
      expect(nudges[0].text).toContain(GOAL.title);
      expect(nudges[0].text).toContain("A 'Gift wrap' tickbox appears on the checkout page");
      expect(reply.text).toBe("This is being built now, so I passed what we agreed to the build. The coding agent gets it at its next round.");
      expect(after).toMatchObject({ state: "building", pendingSince: null });
      expect((await listEvents(db, item.id)).map((e) => e.kind)).not.toContain("revived");
    });

    test.each(["pr_open", "failed", "stopped"] as const)("%s: no new triage; the chat says to use Retry on the item page", async (state) => {
      const { t, item, nudges, reply, after } = await fileOnto(state);
      expect(nudges).toEqual([]);
      expect(reply.text).toBe(retryComment({ ...item, state }));
      expect(reply.text).not.toMatch(/[`*_]/);
      expect(after).toMatchObject({ state, pendingSince: null });
      expect((await listEvents(db, item.id)).map((e) => e.kind)).not.toContain("revived");
      expect(await t.alarmAt()).toBeNull();
      // The ticket comment promises no readiness check.
      expect(t.adapter.posted[0].body).toMatch(/^Agreed in chat with the project owner:/);
    });
  });

  test("a double-tapped confirm posts once and both taps get filed", async () => {
    const t = await setup([{ text: "Got it." }, SETTLED], [{ args: { externalId: "id-1", why: "Same work." } }]);
    t.adapter.search = [ticket(1)];
    const c = await t.connect();
    c.send({ type: "user", chatId: t.chat.id, text: "Free gift wrap at checkout." });
    await c.waitFor("confirm");

    c.send({ type: "confirm", chatId: t.chat.id, choice: "use" });
    c.send({ type: "confirm", chatId: t.chat.id, choice: "use" });
    const filed = await c.waitFor("filed", 2);

    expect(filed[1]).toEqual(filed[0]);
    expect(t.adapter.posted).toHaveLength(1);
    expect(t.adapter.labelled).toHaveLength(1);
    expect(t.adapter.created).toEqual([]);
  });

  test("a paused project's hand-off queues the item without running triage, and filed still goes out", async () => {
    const t = await setup([{ text: "Got it." }, SETTLED], [{ args: { externalId: null, why: "none" } }]);
    await t.stub.setPaused(t.project.id, true);
    const c = await t.connect();
    c.send({ type: "user", chatId: t.chat.id, text: "Free gift wrap at checkout." });
    await c.waitFor("confirm");

    c.send({ type: "confirm", chatId: t.chat.id, choice: "file_new" });
    const [filed] = await c.waitFor("filed");

    const item = await getItemByExternal(db, t.project.id, "github", "id-901");
    expect((filed.item as { id: string }).id).toBe(item?.id);
    expect(item?.state).toBe("checking");
    expect(item?.pendingSince).toBeNull();
    expect(await t.alarmAt()).toBeNull();
    expect((await listEvents(db, item?.id ?? "")).map((e) => e.kind)).toEqual(["chat_goal", "entered", "received_while_paused"]);

    // Resuming the project schedules it.
    await t.stub.setPaused(t.project.id, false);
    const resumed = await getItemByExternal(db, t.project.id, "github", "id-901");
    expect(resumed?.pendingSince).not.toBeNull();
    expect(await t.alarmAt()).not.toBeNull();
  });

  test("bad messages and unknown chats get an error, and the socket stays usable", async () => {
    const t = await setup([{ text: "Which page?" }, OPEN]);
    const c = await t.connect();

    c.send("not json");
    c.send({ type: "user", chatId: t.chat.id });
    c.send({ type: "user", chatId: crypto.randomUUID(), text: "Hello" });
    await c.waitFor("error", 3);

    c.send({ type: "user", chatId: t.chat.id, text: "Customers want gift wrap." });
    const [reply] = await c.waitFor("reply");
    expect(reply.text).toBe("Which page?");
  });

  describe("attachments", () => {
    const upload = (projectId: string) => {
      const id = crypto.randomUUID();
      return insertAttachment(db, {
        id,
        projectId,
        name: "notes.txt",
        kind: "text",
        mime: "text/plain",
        size: 12,
        lines: 3,
        r2Key: `${projectId}/${id}`,
        createdAt: 1000,
      }).then(() => id);
    };

    test("a message over the text limit gets the attach-it-as-a-file error", async () => {
      const t = await setup([{ text: "unused" }]);
      const c = await t.connect();
      c.send({ type: "user", chatId: t.chat.id, text: "x".repeat(20_001) });
      const [error] = await c.waitFor("error");
      expect(error.message).toBe("That message is too long to send as text; attach it as a file instead.");
    });

    test("empty text with one valid attachment is accepted, and history returns the attachment", async () => {
      const t = await setup([{ text: "Got the file." }, OPEN]);
      const id = await upload(t.project.id);
      const c = await t.connect();
      c.send({ type: "user", chatId: t.chat.id, text: "", attachments: [id] });
      await c.waitFor("reply");
      c.send({ type: "history", chatId: t.chat.id });
      const [history] = await c.waitFor("history");
      const messages = history.messages as { role: string; attachments?: { id: string; name: string }[] }[];
      expect(messages[0].attachments?.map((a) => a.name)).toEqual(["notes.txt"]);
    });

    test("six attachments are refused", async () => {
      const t = await setup([{ text: "unused" }]);
      const c = await t.connect();
      c.send({ type: "user", chatId: t.chat.id, text: "hi", attachments: Array.from({ length: 6 }, () => crypto.randomUUID()) });
      const [error] = await c.waitFor("error");
      expect(error.message).toBe("I didn't understand that message.");
    });

    test("an attachment of another project is not found, and no turn runs", async () => {
      const t = await setup([{ text: "unused" }]);
      const other = await createProject(db, {
        name: "Other",
        sourceKind: "github",
        sourceRef: `acme/${crypto.randomUUID()}`,
        repo: "acme/other",
        status: "active",
        specMd: "",
        contextMd: "",
        policyMd: "",
        settings: {},
      });
      const foreign = await upload(other.id);
      const c = await t.connect();
      c.send({ type: "user", chatId: t.chat.id, text: "see this", attachments: [foreign] });
      const [error] = await c.waitFor("error");
      expect(error.message).toBe("I couldn't find one of those attachments; attach it again.");
      expect(c.received.some((m) => m.type === "token" || m.type === "reply")).toBe(false);
      expect(t.converseModel.prompts).toHaveLength(0);
    });
  });

  test("apply over the socket returns a changes message", async () => {
    const t = await setup([{ calls: [{ name: "update_ticket", args: { key: "#5", priority: "urgent" } }] }, { text: "Waiting for your tap." }, OPEN]);
    const c = await t.connect();

    c.send({ type: "user", chatId: t.chat.id, text: "Make #5 urgent." });
    const [reply] = await c.waitFor("reply");
    const [status] = await c.waitFor("status");
    const [pending] = await c.waitFor("changes");
    expect(status).toEqual({ type: "status", text: "Preparing changes to #5…" });
    expect(c.received.indexOf(status)).toBeLessThan(c.received.indexOf(reply));
    expect(pending).toMatchObject({ type: "changes", mode: "pending", rows: [{ externalKey: "#5", field: "priority", to: "Urgent", status: "pending" }] });

    c.send({ type: "history", chatId: t.chat.id });
    const [history] = await c.waitFor("history");
    expect(history.changes).toEqual({ mode: pending.mode, rows: pending.rows });

    // Apply names the rows on the card: none, or none at all, is a bad message.
    c.send({ type: "changes", chatId: t.chat.id, action: "apply" });
    c.send({ type: "changes", chatId: t.chat.id, action: "apply", ids: [] });
    c.send({ type: "changes", chatId: t.chat.id, action: "apply", ids: [""] });
    await c.waitFor("error", 3);
    expect(t.adapter.updates).toEqual([]);

    c.send({ type: "changes", chatId: t.chat.id, action: "apply", ids: (pending.rows as { id: string }[]).map((r) => r.id) });
    const [, done] = await c.waitFor("changes", 2);
    expect(done).toMatchObject({ type: "changes", mode: "done", rows: [{ externalKey: "#5", status: "applied" }] });
    expect(t.adapter.updates).toEqual([{ externalId: "id-5", changes: { priority: 1 } }]);
  });

  test("Apply doesn't pick up a ticket that closed after it was proposed", async () => {
    const t = await setup([{ calls: [{ name: "pick_up", args: { key: "#5" } }] }, { text: "Waiting for your tap." }, OPEN]);
    const c = await t.connect();

    c.send({ type: "user", chatId: t.chat.id, text: "Pick up #5." });
    const [pending] = await c.waitFor("changes");
    t.adapter.closed = ["id-5"];
    c.send({ type: "changes", chatId: t.chat.id, action: "apply", ids: (pending.rows as { id: string }[]).map((r) => r.id) });
    const [, after] = await c.waitFor("changes", 2);

    expect(after).toMatchObject({ mode: "pending", rows: [{ kind: "pick_up", status: "failed", error: "#5 is closed; I only pick up open tickets." }] });
    expect(t.adapter.labelled).toEqual([]);
    expect(await getItemByExternal(db, t.project.id, "github", "id-5")).toBeNull();
  });

  test("pick_up starts triage once; a second pick_up reports already active", async () => {
    const pickUp: Scripted = { calls: [{ name: "pick_up", args: { key: "#5" } }] };
    const t = await setup([pickUp, { text: "Queued #5." }, OPEN, pickUp, { text: "#5 is already with me." }, OPEN], [], { actionMode: "trusted" });
    const c = await t.connect();

    c.send({ type: "user", chatId: t.chat.id, text: "Pick up #5." });
    const [first] = await c.waitFor("changes");
    expect(first).toMatchObject({ mode: "done", rows: [{ kind: "pick_up", externalKey: "#5", to: "queued for Phil", status: "applied" }] });
    const item = await getItemByExternal(db, t.project.id, "github", "id-5");
    expect(item?.state).toBe("checking");
    expect(item?.pendingSince).not.toBeNull();
    expect(await t.alarmAt()).not.toBeNull();
    expect(t.adapter.labelled).toEqual([{ externalId: "id-5", label: "phil" }]);

    c.send({ type: "user", chatId: t.chat.id, text: "Pick up #5 again." });
    const [, second] = await c.waitFor("changes", 2);
    expect(second).toMatchObject({ mode: "done", rows: [{ kind: "pick_up", to: "already checking", status: "applied" }] });
    const events = await listEvents(db, item?.id ?? "");
    expect(events.filter((e) => e.kind === "entered").map((e) => e.detail)).toEqual([{ via: "chat" }]);
    expect(t.adapter.labelled).toHaveLength(1);
  });
});
