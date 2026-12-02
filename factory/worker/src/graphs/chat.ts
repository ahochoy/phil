// The chat graph: one thread per chat (`chat:<id>`). The user talks a task through with Phil; once the
// goal is settled Phil looks for a ticket that is the same work, the user confirms with one tap, and
// Phil comments on that ticket or files a new one, then hands the item to intake.
//
//   START → converse ─┬─ not settled ─→ listen (interrupt: next message) ─→ converse
//                     └─ settled ─→ find_ticket → confirm (interrupt: the tap) ─┬─ a message ─→ converse
//                                                                               └─ use / file_new
//                                            hand_off → END ←─ file_or_comment ←┘
//
// As in the intake graph, the nodes that wait (`listen`, `confirm`) only interrupt, and the nodes with
// side effects (model calls, comments, tickets) never do: LangGraph reruns an interrupted node from its
// start on resume, so a waiting node must hold nothing that can't run twice.
//
// Failures don't throw out of the graph: the turn reports an error and the thread goes back to a wait.
// A failed reply or ticket search waits at `listen` for the next message; a failed filing waits at
// `confirm` for another tap, and `progress` makes that retry skip whatever already happened.
import "../langgraph-runtime";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage, HumanMessage, SystemMessage } from "@langchain/core/messages";
import { Annotation, Command, END, START, StateGraph, interrupt } from "@langchain/langgraph";
import { D1CheckpointSaver } from "../checkpoint/d1-saver";
import { agreedGoalComment } from "../comments";
import { type ProjectContext, loadProjectContext } from "../context";
import {
  type Item,
  type Project,
  type Step,
  appendEvent,
  getChat,
  getItem,
  getItemByExternal,
  recordModelCall,
  setChat,
  upsertItem,
} from "../db/repo";
import type { SqlDb } from "../db/sql";
import type { Env } from "../env";
import * as judgeModule from "../judge/judge";
import { type ChatTurn, type JudgeDeps, JudgeError, type SettledGoal, contextText } from "../judge/judge";
import conversePrompt from "../judge/prompts/converse.md";
import { makeChatModel, modelFor, streamReply } from "../model/client";
import type { Ticket, TicketAdapter } from "../tickets/types";

export type ChatDeps = {
  env: Env;
  db: SqlDb;
  project: Project;
  adapter: TicketAdapter;
  // Tests pass a fake here; otherwise each step's model is reached through AI Gateway.
  model?: (step: Step) => Promise<BaseChatModel>;
  // Tests replace judgement calls here (matchTicket, settleGoal).
  judge?: Partial<typeof judgeModule>;
  // Starts intake for the filed item. The ProjectAgent passes its own scheduling path (with the pause
  // handling); `created` is false when the ticket already had an item.
  handOff?: (item: Item, created: boolean) => Promise<void>;
};

export type ChatInput = { text: string } | { confirm: "use" | "file_new" };
// The match shows who opened the ticket and how it starts, so the owner can spot a ticket an outsider
// wrote to be matched. `preview` is plain text; the page must render it as text.
export type ConfirmCard = {
  match: { externalKey: string; url: string; title: string; author: string; preview: string } | null;
  draft: { title: string; body: string };
};
export type FiledItem = { id: string; externalKey: string; url: string };
/** What one turn produced, in the order the socket sends it: reply, confirm card, filed, error. */
export type ChatOutput = { reply?: string; confirm?: ConfirmCard; filed?: FiledItem; error?: string };
/** A chat rebuilt from its thread: the messages, plus the confirm card or the filed item if there is one. */
export type ChatHistory = { messages: ChatTurn[]; confirm?: ConfirmCard; filed?: FiledItem };

type Goal = { title: string; body: string };
type TicketRef = { externalId: string; externalKey: string; url: string; title: string; author: string; preview: string };
// How far file_or_comment got, so a retried tap never creates or posts twice. Its side effects, the
// ones people can see, are a ticket created or a comment posted (hasSideEffect); once one happened the
// chat is bound to that ticket.
type Progress = {
  ticket: TicketRef | null;
  matched: boolean;
  ticketCreated: boolean;
  commentId: string | null;
  itemId: string | null;
  itemCreated: boolean;
  commentRecorded: boolean;
  labelled: boolean;
};
type ConfirmAnswer = { choice: "use" | "file_new" } | { text: string };

const PHIL_LABEL = "phil";
const SEARCH_LIMIT = 10;
const RECENT_TICKETS = 20;
const NEW_CHAT_TITLE = "New chat";
const TITLE_CHARS = 60;
const ERROR_CHARS = 500;
const PREVIEW_CHARS = 300;
const NO_PROGRESS: Progress = {
  ticket: null,
  matched: false,
  ticketCreated: false,
  commentId: null,
  itemId: null,
  itemCreated: false,
  commentRecorded: false,
  labelled: false,
};

function hasSideEffect(p: Progress): boolean {
  return p.ticketCreated || p.commentId !== null;
}

function latest<T>(initial: () => T) {
  return Annotation<T>({ reducer: (_old: T, next: T) => next, default: initial });
}

const ChatState = Annotation.Root({
  messages: Annotation<ChatTurn[]>({ reducer: (old, added) => old.concat(added), default: () => [] }),
  // The settled goal; null while the conversation is open.
  goal: latest<Goal | null>(() => null),
  match: latest<TicketRef | null>(() => null),
  choice: latest<"use" | "file_new" | null>(() => null),
  progress: latest<Progress>(() => NO_PROGRESS),
  // Set when a step failed; the turn ends at a wait.
  failed: latest<boolean>(() => false),
});
type S = typeof ChatState.State;

const threadConfig = (chatId: string) => ({ configurable: { thread_id: `chat:${chatId}` } });

function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, ERROR_CHARS);
}

/** A ticket body as one line of plain text: tags, link targets and Markdown markers dropped, whitespace collapsed. */
export function plainPreview(body: string, max = PREVIEW_CHARS): string {
  return body
    .replace(/<[^>]*>/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*#>~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function ref(ticket: Ticket): TicketRef {
  return {
    externalId: ticket.externalId,
    externalKey: ticket.externalKey,
    url: ticket.url,
    title: ticket.title,
    author: ticket.author,
    preview: plainPreview(ticket.body),
  };
}

// The conversation as chat messages. The project context rides in the first user message, so the
// system prompt stays static (the cache prefix).
function promptMessages(turns: ChatTurn[], ctx: ProjectContext): BaseMessage[] {
  const context = `<project_context>\n${contextText(ctx)}\n</project_context>\n\n`;
  return [
    new SystemMessage({ content: [{ type: "text", text: conversePrompt, cache_control: { type: "ephemeral" } }] }),
    ...turns.map((t, i) => (t.role === "user" ? new HumanMessage(i === 0 ? context + t.text : t.text) : new AIMessage(t.text))),
  ];
}

function card(values: Partial<S>): ConfirmCard {
  const match = values.match ?? null;
  return {
    match: match
      ? { externalKey: match.externalKey, url: match.url, title: match.title, author: match.author, preview: match.preview }
      : null,
    draft: values.goal as Goal,
  };
}

function buildGraph(deps: ChatDeps, chatId: string, onToken: (token: string) => void, out: ChatOutput) {
  const { db, adapter, project } = deps;
  const judge = { ...judgeModule, ...deps.judge };
  const judgeDeps: JudgeDeps = { env: deps.env, db, project, tag: { chat: chatId }, model: deps.model };
  const chatModel = (step: Step): Promise<BaseChatModel> =>
    deps.model
      ? deps.model(step)
      : makeChatModel(deps.env, { step, model: modelFor(step, project.settings), tag: { chat: chatId }, logPayloads: project.settings.logPayloads });

  // Chat failures have no item; they're recorded item-less, with the chat, for Phil's developers.
  const logFailure = (step: string, err: unknown) => appendEvent(db, null, "chat_failed", { chatId, step, error: errorMessage(err) });

  return new StateGraph(ChatState)
    .addNode("converse", async (state: S): Promise<Partial<S>> => {
      const ctx = await loadProjectContext(project);
      let reply: Awaited<ReturnType<typeof streamReply>>;
      try {
        reply = await streamReply(await chatModel("converse"), promptMessages(state.messages, ctx), onToken);
      } catch (err) {
        // A reply cut off part way isn't kept: the page drops what it showed when the error arrives.
        await logFailure("converse", err);
        out.error = "I couldn't reply just now. Send that again and I'll pick it up.";
        return { goal: null, failed: true };
      }
      await recordModelCall(db, { chatId, step: "converse", model: modelFor("converse", project.settings), ...reply.usage });
      out.reply = reply.text;
      const turn: ChatTurn = { role: "assistant", text: reply.text };
      let verdict: SettledGoal = { settled: false, goal: null };
      try {
        verdict = await judge.settleGoal(judgeDeps, ctx, [...state.messages, turn]);
      } catch (err) {
        // The reply already went out, so keep it; an unsettled goal just waits for the next message.
        await logFailure("record_goal", err);
      }
      return { messages: [turn], goal: verdict.goal, match: null, failed: false };
    })
    .addNode("listen", (): Partial<S> => {
      const text = interrupt<string, string>("message");
      return { messages: [{ role: "user", text }], failed: false };
    })
    .addNode("find_ticket", async (state: S): Promise<Partial<S>> => {
      const goal = state.goal as Goal;
      let candidates: Ticket[];
      try {
        const [found, recent] = await Promise.all([
          adapter.searchTickets(goal.title, { open: true, limit: SEARCH_LIMIT }),
          adapter.recentOpenTickets(RECENT_TICKETS),
        ]);
        // Search results first, then the recent tickets they don't already include.
        const byId = new Map<string, Ticket>();
        for (const t of [...found, ...recent]) if (!byId.has(t.externalId)) byId.set(t.externalId, t);
        candidates = [...byId.values()];
      } catch (err) {
        await logFailure("find_ticket", err);
        out.error = "I couldn't search the project's tickets just now. Say \"try again\" and I'll look again.";
        return { goal: null, failed: true };
      }
      let match: TicketRef | null = null;
      try {
        const verdict = await judge.matchTicket(judgeDeps, `${goal.title}\n\n${goal.body}`, candidates);
        const found = candidates.find((t) => t.externalId === verdict.externalId);
        if (verdict.externalId !== null && found) match = ref(found);
      } catch (err) {
        await logFailure("match_ticket", err);
        // Invalid output twice: no match. Filing a duplicate is a small mistake; a wrong match isn't.
        if (!(err instanceof JudgeError)) {
          out.error = "I couldn't check the project's tickets just now. Say \"try again\" and I'll look again.";
          return { goal: null, failed: true };
        }
      }
      return { match, failed: false };
    })
    .addNode("confirm", (): Partial<S> => {
      const answer = interrupt<string, ConfirmAnswer>("confirm");
      // A message instead of a tap: back to the conversation, which settles the goal again. runChatTurn
      // refuses text once filing had a side effect, so here nothing has happened and it all starts over.
      if ("text" in answer) {
        return { messages: [{ role: "user", text: answer.text }], goal: null, match: null, choice: null, progress: NO_PROGRESS, failed: false };
      }
      return { choice: answer.choice, failed: false };
    })
    .addNode("file_or_comment", async (state: S): Promise<Partial<S>> => {
      const goal = state.goal as Goal;
      const useMatch = state.choice === "use" && state.match !== null;
      // A retried tap follows the current choice and match. Before any side effect that's free;
      // after one, the tap must agree with the ticket already filed or commented on.
      let p: Progress = hasSideEffect(state.progress) ? { ...state.progress } : { ...NO_PROGRESS };
      if (p.ticket) {
        const agrees = useMatch ? p.matched && p.ticket.externalId === state.match?.externalId : !p.matched;
        if (!agrees) {
          out.error = p.matched
            ? `I've already commented on ${p.ticket.externalKey}. Tap "use" to finish filing it, or start a new chat.`
            : `I've already filed ${p.ticket.externalKey}. Tap "file new" to finish filing it, or start a new chat.`;
          return { failed: true };
        }
      }
      try {
        if (!p.ticket) {
          if (useMatch && state.match) {
            p = { ...p, ticket: state.match, matched: true };
          } else {
            const created = await adapter.createTicket({ title: goal.title, body: goal.body, labels: [PHIL_LABEL] });
            p = { ...p, ticket: ref(created), ticketCreated: true, labelled: true };
          }
        }
        const ticket = p.ticket as TicketRef;
        // The comment goes before the item is made, so a failed post leaves nothing behind.
        if (p.matched && !p.commentId) {
          // A ticket already queued isn't checked again (hand_off), so its comment doesn't say it will be.
          const existing = await getItemByExternal(db, project.id, project.sourceKind, ticket.externalId);
          const { id } = await adapter.postComment(ticket.externalId, agreedGoalComment(goal, { queued: existing?.state !== "ready" }));
          p.commentId = id;
        }
        if (!p.itemId) {
          const { item, created } = await upsertItem(db, project.id, {
            kind: project.sourceKind,
            externalId: ticket.externalId,
            externalKey: ticket.externalKey,
            externalUrl: ticket.url,
            title: ticket.title,
          });
          p.itemId = item.id;
          p.itemCreated = created;
        }
        // Recorded against the item, for the loop guard.
        if (p.commentId && !p.commentRecorded) {
          await appendEvent(db, p.itemId, "comment_posted", { commentId: p.commentId });
          p.commentRecorded = true;
        }
        if (!p.labelled) {
          await adapter.addLabel(ticket.externalId, PHIL_LABEL);
          p.labelled = true;
        }
      } catch (err) {
        await logFailure("file_or_comment", err);
        out.error = "I couldn't reach the ticket system just now. Tap again to retry.";
        return { progress: p, failed: true };
      }
      return { progress: p, failed: false };
    })
    .addNode("hand_off", async (state: S): Promise<Partial<S>> => {
      const item = await getItem(db, state.progress.itemId as string);
      if (!item) throw new Error(`item ${state.progress.itemId} not found`);
      // Readiness reads the agreed goal from here: Phil's comment is left out of the ticket text.
      await appendEvent(db, item.id, "chat_goal", { chatId, ...(state.goal as Goal) });
      // An item that's already ready stays queued: no new pass, no second "Queued" comment.
      if (item.state !== "ready") await deps.handOff?.(item, state.progress.itemCreated);
      await setChat(db, chatId, { state: "filed", itemId: item.id });
      out.filed = { id: item.id, externalKey: item.externalKey, url: item.externalUrl };
      return {};
    })
    .addEdge(START, "converse")
    .addConditionalEdges("converse", (s: S) => (s.failed || s.goal === null ? "listen" : "find_ticket"), ["listen", "find_ticket"])
    .addEdge("listen", "converse")
    .addConditionalEdges("find_ticket", (s: S) => (s.failed ? "listen" : "confirm"), ["listen", "confirm"])
    .addConditionalEdges("confirm", (s: S) => (s.choice === null ? "converse" : "file_or_comment"), ["converse", "file_or_comment"])
    .addConditionalEdges("file_or_comment", (s: S) => (s.failed ? "confirm" : "hand_off"), ["confirm", "hand_off"])
    .addEdge("hand_off", END)
    .compile({ checkpointer: new D1CheckpointSaver(db) });
}

type Graph = ReturnType<typeof buildGraph>;

// Where the thread waits (`listen` or `confirm`), and whether a run stopped part way without waiting
// (a node threw: the database or a bug).
async function threadState(graph: Graph, chatId: string) {
  const snapshot = await graph.getState(threadConfig(chatId));
  const waiting = snapshot.tasks.find((t) => t.interrupts.length > 0)?.name ?? null;
  const stalledAt = waiting === null && snapshot.next.length > 0 ? snapshot.next[0] : null;
  return { snapshot, waiting, stalledAfterTap: stalledAt === "file_or_comment" || stalledAt === "hand_off" };
}

async function filedItem(db: SqlDb, itemId: string | null): Promise<FiledItem | undefined> {
  const item = itemId ? await getItem(db, itemId) : null;
  return item ? { id: item.id, externalKey: item.externalKey, url: item.externalUrl } : undefined;
}

/**
 * Runs one chat turn: a message, or the tap on the confirm card. Reply tokens go to onToken as they
 * stream. A confirm is accepted only while the chat shows its card; a confirm on a filed chat (a
 * double tap or a replay) returns the filed item again and does nothing else.
 */
export async function runChatTurn(
  deps: ChatDeps,
  chatId: string,
  input: ChatInput,
  onToken: (token: string) => void,
): Promise<ChatOutput> {
  const { db } = deps;
  const chat = await getChat(db, chatId);
  if (!chat || chat.projectId !== deps.project.id) return { error: "I can't find that chat on this project." };
  if (chat.state === "filed") {
    if ("confirm" in input) return { filed: await filedItem(db, chat.itemId) };
    return { error: "This chat has already filed its ticket. Start a new chat for new work." };
  }

  const out: ChatOutput = {};
  const graph = buildGraph(deps, chatId, onToken, out);
  const config = threadConfig(chatId);
  const { snapshot, waiting, stalledAfterTap } = await threadState(graph, chatId);
  // Once filing created a ticket or posted a comment, the chat is bound to that ticket: new text would
  // reopen the goal under it, so it's refused and the graph stays where it is.
  const progress = (snapshot.values as Partial<S>).progress;
  if ("text" in input && progress?.ticket && hasSideEffect(progress)) {
    return { error: `This chat already filed ${progress.ticket.externalKey}; start a new chat` };
  }
  if ("confirm" in input) {
    if (chat.state !== "confirm") return { error: "There's nothing to confirm yet." };
    // A run that threw after the last tap (the database, in hand_off) carries on from where it stopped.
    if (stalledAfterTap) await graph.invoke(null, config);
    else if (waiting === "confirm") await graph.invoke(new Command({ resume: { choice: input.confirm } }), config);
    else return { error: "There's nothing to confirm yet." };
  } else {
    if (chat.title === NEW_CHAT_TITLE) await setChat(db, chatId, { title: input.text.trim().slice(0, TITLE_CHARS) });
    if (waiting === "confirm") await graph.invoke(new Command({ resume: { text: input.text } }), config);
    else if (waiting === "listen") await graph.invoke(new Command({ resume: input.text }), config);
    // A new thread, or one whose last run stopped part way: start a run with the message.
    else await graph.invoke({ messages: [{ role: "user", text: input.text }] }, config);
  }

  const after = await threadState(graph, chatId);
  if (after.waiting === "confirm") {
    out.confirm = card(after.snapshot.values as Partial<S>);
    await setChat(db, chatId, { state: "confirm" });
  } else if (after.waiting === "listen" && chat.state !== "open") {
    await setChat(db, chatId, { state: "open" });
  }
  return out;
}

/** The chat rebuilt from its thread's checkpoint, for a page that (re)connects. */
export async function chatHistory(deps: Pick<ChatDeps, "env" | "db" | "project">, chatId: string): Promise<ChatHistory> {
  const chat = await getChat(deps.db, chatId);
  if (!chat || chat.projectId !== deps.project.id) return { messages: [] };
  // Reading the checkpoint runs no node, so the graph never touches the ticket system here.
  const graph = buildGraph({ ...deps, adapter: {} as TicketAdapter }, chatId, () => undefined, {});
  const { snapshot, waiting } = await threadState(graph, chatId);
  const values = snapshot.values as Partial<S>;
  const history: ChatHistory = { messages: values.messages ?? [] };
  if (waiting === "confirm") history.confirm = card(values);
  if (chat.state === "filed") {
    const filed = await filedItem(deps.db, chat.itemId);
    if (filed) history.filed = filed;
  }
  return history;
}
