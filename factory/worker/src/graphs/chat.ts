// The chat graph: one thread per chat (`chat:<id>`). The user talks a task through with Phil; once the
// goal is settled Phil looks for a ticket that is the same work, the user confirms with one tap, and
// Phil comments on that ticket or files a new one, then hands the item to triage. In `converse` Phil
// can also read the project's tickets and code and propose or make ticket changes (chat/tools.ts);
// the changes card's Apply and Cancel run outside the graph.
//
//   START → converse ─┬─ not settled ─→ listen (interrupt: next message) ─→ converse
//                     └─ settled ─→ find_ticket → confirm (interrupt: the tap) ─┬─ a message ─→ converse
//                                                                               └─ use / file_new
//                                            hand_off → END ←─ file_or_comment ←┘
//
// A message after END starts a new run on the same thread: the conversation carries on, and the goal
// and filing progress start over.
//
// As in the triage graph, the nodes that wait (`listen`, `confirm`) only interrupt, and the nodes with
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
import {
  BUDGET_UNAVAILABLE_TEXT,
  FactoryBudgetError,
  FactoryBudgetUnavailableError,
  ledgerFor,
  refusalText,
  withFactoryHold,
} from "../budget/hold";
import type { LedgerPort } from "../budget/ledger";
import {
  type ChangeRow,
  type ChangesCard,
  type PickUp,
  type Revise,
  applyRows,
  cancelRows,
  changesCard,
  changesThisChat,
  pendingChanges,
} from "../chat/changes";
import { IMAGE_BUDGET_BYTES, attachmentLine, quotedName, readAttachmentDataUrl, turnWithAttachments } from "../chat/attachments";
import { type Surfaced, type ToolContext, chatTools } from "../chat/tools";
import { D1CheckpointSaver } from "../checkpoint/d1-saver";
import { type CodeReader, codeReader } from "../code/github-code";
import { agreedGoalComment } from "../comments";
import { type ProjectContext, loadProjectContext } from "../context";
import {
  type ActionMode,
  type AttachmentRef,
  type Item,
  type Project,
  type Step,
  actionMode,
  appendEvent,
  getAttachment,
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
import { makeChatModel, modelFor } from "../model/client";
import { runToolLoop } from "../model/tool-loop";
import { type RevisionEnded, revisionStoppedByPr } from "../run/contract";
import { instructionLine } from "../ticket-sync/events";
import type { Ticket, TicketAdapter } from "../tickets/types";

// Items whose ticket a chat-agreed goal doesn't send back through triage (hand_off).
const PAST_TRIAGE: ReadonlySet<Item["state"]> = new Set(["ready", "building", "pr_open", "failed", "stopped", "merged"]);

export type ChatDeps = {
  env: Env;
  db: SqlDb;
  project: Project;
  adapter: TicketAdapter;
  // Tests pass a fake here; otherwise each step's model is reached through AI Gateway.
  model?: (step: Step) => Promise<BaseChatModel>;
  // Tests replace judgement calls here (matchTicket, settleGoal).
  judge?: Partial<typeof judgeModule>;
  // Starts triage for the filed item. The ProjectAgent passes its own scheduling path (with the pause
  // handling); `created` is false when the ticket already had an item. An item past triage (building,
  // or a build that ended) isn't sent back: what comes back is what the chat tells the user instead.
  handOff?: (item: Item, created: boolean, goal: { title: string; body: string }) => Promise<string | null | void>;
  // Queues an existing ticket for Phil (the pick_up tool). The ProjectAgent passes its own lifecycle.
  pickUp: PickUp;
  // Queues a revision of a PR Phil opened (the revise_pr tool): a refusal, or null once queued. The
  // ProjectAgent passes its build queue.
  revise: Revise;
  // Reads the project's code. Left undefined, the chat reads the project's repo through the GitHub
  // App; null means no code reading (the tools say the app isn't installed).
  code?: CodeReader | null;
  // The factory budget each model call holds money with. Tests pass a fake; otherwise the Ledger.
  ledger?: LedgerPort;
};

// Apply and Cancel carry the ids of the rows on the card the user tapped, so a row proposed since (one
// the user never saw) is never applied or cancelled by that tap.
export type ChatInput = { text: string; attachments?: AttachmentRef[] } | { confirm: "use" | "file_new" } | { changes: "apply" | "cancel"; ids: string[] };
// The match shows who opened the ticket and how it starts, so the owner can spot a ticket an outsider
// wrote to be matched. `preview` is plain text; the page must render it as text.
export type ConfirmCard = {
  match: { externalKey: string; url: string; title: string; author: string; preview: string } | null;
  draft: { title: string; body: string };
};
export type FiledItem = { id: string; externalKey: string; url: string };
/** What one turn produced, in the order the socket sends it: reply, changes card, confirm card, filed, error. */
export type ChatOutput = { reply?: string; changes?: ChangesCard; confirm?: ConfirmCard; filed?: FiledItem; error?: string };
/**
 * A chat rebuilt from its thread: the messages, plus the changes waiting for Apply, the confirm card
 * and the filed item, each if there is one.
 */
export type ChatHistory = { messages: ChatTurn[]; changes?: ChangesCard; confirm?: ConfirmCard; filed?: FiledItem };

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
type MessageAnswer = { text: string; attachments?: AttachmentRef[] };
type ConfirmAnswer = { choice: "use" | "file_new" } | MessageAnswer;

// A user turn for the thread; the attachments key is left out when there are none.
function userTurn(answer: MessageAnswer): ChatTurn {
  return { role: "user", text: answer.text, ...(answer.attachments?.length ? { attachments: answer.attachments } : {}) };
}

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
  // Tickets a search or list returned in this chat, the change tools' targets; it only grows.
  surfaced: Annotation<Surfaced>({
    reducer: (old, added) => [...old, ...added.filter((s) => !old.some((o) => o.key === s.key))],
    default: () => [],
  }),
  // PR numbers get_pr_checks returned in this chat, which the PR tools may target; it only grows.
  prsSeen: Annotation<number[]>({
    reducer: (old, added) => [...old, ...added.filter((n, i) => !old.includes(n) && added.indexOf(n) === i)],
    default: () => [],
  }),
  // Image attachments the model refused; they are never sent again, so one refused image doesn't break
  // every later turn. It only grows, and a thread checkpointed before it existed starts it empty.
  imagesRefused: Annotation<string[]>({
    reducer: (old, added) => [...old, ...added.filter((id, i) => !old.includes(id) && added.indexOf(id) === i)],
    default: () => [],
  }),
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

const MODE_LINES: Record<ActionMode, string> = {
  cautious: "Action mode: cautious (every change waits for the user's tap on Apply)",
  trusted: "Action mode: trusted (changes to tickets the user named apply at once; others wait for the user's tap on Apply)",
};

// Ticket titles, values and errors come from the ticket system, where anyone who can file a ticket
// writes them. In <chat_state> each stays on its own line and can't close the block or open a tag.
function stateLine(text: string): string {
  return text.replace(/\s+/g, " ").replace(/</g, "‹").replace(/>/g, "›");
}

/** What the chat has done so far, for the model: the action mode, the tickets it surfaced and its changes. */
export function chatStateText(mode: ActionMode, surfaced: Surfaced, changes: ChangeRow[]): string {
  const tickets = surfaced.length ? surfaced.map((s) => `- ${stateLine(`${s.key} ${s.title}`)}`).join("\n") : "none";
  const rows = changes.length
    ? changes
        .map((r) => `- ${stateLine(`${r.externalKey} ${r.field}: ${r.from ?? "none"} → ${r.to} (${r.status}${r.error ? `: ${r.error}` : ""})`)}`)
        .join("\n")
    : "none";
  return `${MODE_LINES[mode]}\n\nTickets in this chat:\n${tickets}\n\nChanges in this chat:\n${rows}`;
}

/** Images go to the model from this many of the user's most recent turns that have images. */
export const IMAGE_TURNS = 3;
/** What an image counts for in the budget's hold estimate, in characters (about 1,600 tokens). */
export const IMAGE_CHARS = 3200;

const IMAGE_REFUSAL_TEXT = "This chat's model can't read images. Choose one that can in the project's settings, or describe the image.";
const IMAGE_TOO_BIG_TEXT = "That image is too big for this chat's model. Send a smaller one, or describe the image.";

// A provider error that says the model takes no image input at all, as opposed to one about a single
// image (its size or dimensions).
const IMAGE_CAPABILITY_ERROR = /\b(not|n't)\s+(support|supported|enabled|allowed)\b|unsupported|vision|multimodal|modalit/i;

const earlierImageLine = (a: AttachmentRef) =>
  `[Image "${quotedName(a.name)}" was shown earlier and is no longer attached; ask the user to attach it again if you need it.]`;
const unreadableImageLine = (a: AttachmentRef) =>
  `[Image "${quotedName(a.name)}" couldn't be loaded; ask the user to attach it again if you need it.]`;
const refusedImageLine = (a: AttachmentRef) =>
  `[Image "${quotedName(a.name)}" couldn't be read by this chat's model; ask the user to describe it if you need it.]`;

// An image as a data URL, or null when it can't be read (its record or its object is gone).
async function imageUrl(env: Env, db: SqlDb, ref: AttachmentRef): Promise<string | null> {
  try {
    const a = await getAttachment(db, ref.id);
    return a ? await readAttachmentDataUrl(env, a) : null;
  } catch (err) {
    console.error("chat.image_read_failed", { attachmentId: ref.id, error: errorMessage(err) });
    return null;
  }
}

// The images the prompt sends: from the newest IMAGE_TURNS turns that have images, newest first, while
// their recorded sizes fit in IMAGE_BUDGET_BYTES. The first that doesn't fit ends it: it and every older
// image are left out, so what is sent is always the newest run of images. An image the model refused
// is never sent, and doesn't count as one.
function imagesToSend(turns: ChatTurn[], refused: ReadonlySet<string>): Set<string> {
  const sendable = (t: ChatTurn) => (t.attachments ?? []).filter((a) => a.kind === "image" && !refused.has(a.id));
  const imageTurns = turns.filter((t) => t.role === "user" && sendable(t).length > 0).slice(-IMAGE_TURNS);
  const newestFirst = imageTurns.flatMap(sendable).reverse();
  const send = new Set<string>();
  let bytes = 0;
  for (const a of newestFirst) {
    if (bytes + a.size > IMAGE_BUDGET_BYTES) break;
    bytes += a.size;
    send.add(a.id);
  }
  return send;
}

// A user turn with attachments: one text part (the words, a line for each file, small text files whole),
// then the turn's images that are sent. A turn without attachments stays a string.
async function userMessage(
  env: Env,
  db: SqlDb,
  turn: ChatTurn,
  prefix: string,
  send: Set<string>,
  refused: ReadonlySet<string>,
): Promise<HumanMessage> {
  if (!turn.attachments?.length) return new HumanMessage(prefix + turn.text);
  const images = turn.attachments.filter((a) => a.kind === "image");
  // The reads for one turn run together.
  const urls = new Map(
    await Promise.all(images.map(async (a) => [a.id, send.has(a.id) ? await imageUrl(env, db, a) : null] as const)),
  );
  const lineFor = (a: AttachmentRef) => {
    if (a.kind !== "image") return attachmentLine(a);
    if (refused.has(a.id)) return refusedImageLine(a);
    if (!send.has(a.id)) return earlierImageLine(a);
    return urls.get(a.id) ? attachmentLine(a) : unreadableImageLine(a);
  };
  const text = prefix + (await turnWithAttachments(env, db, turn.text, turn.attachments, lineFor));
  const imageParts = images.flatMap((a) => {
    const url = urls.get(a.id);
    return url ? [{ type: "image_url" as const, image_url: { url } }] : [];
  });
  return new HumanMessage({ content: [{ type: "text", text }, ...imageParts] });
}

/**
 * The conversation as chat messages. The project context and the chat state ride in the first user
 * message, so the system prompt stays static (the cache prefix). Attachments are read here: small text
 * files go in whole, and the newest images within the budget (imagesToSend) go in as image parts. An
 * image the model refused (`refused`, by attachment id) is never sent; a line says it couldn't be read.
 */
export async function promptMessages(
  turns: ChatTurn[],
  ctx: ProjectContext,
  chatState: string,
  env: Env,
  db: SqlDb,
  refused: ReadonlySet<string> = new Set(),
): Promise<BaseMessage[]> {
  const context = `<project_context>\n${contextText(ctx)}\n</project_context>\n\n<chat_state>\n${chatState}\n</chat_state>\n\n`;
  const send = imagesToSend(turns, refused);
  const messages: BaseMessage[] = [];
  // One turn at a time, so only one turn's images are being read and encoded at once.
  for (const [i, t] of turns.entries()) {
    messages.push(t.role === "user" ? await userMessage(env, db, t, i === 0 ? context : "", send, refused) : new AIMessage(t.text));
  }
  return [new SystemMessage({ content: [{ type: "text", text: conversePrompt, cache_control: { type: "ephemeral" } }] }), ...messages];
}

/** A message's size for the factory budget's hold estimate: its text length, and IMAGE_CHARS for each image. */
export function messageChars(m: BaseMessage): number {
  if (typeof m.content === "string") return m.content.length;
  return m.content.reduce((n, part) => {
    if (part.type === "image_url") return n + IMAGE_CHARS;
    return n + ("text" in part && typeof part.text === "string" ? part.text.length : 0);
  }, 0);
}

// The images a refusal is put down to: those the prompt sent with the user's newest message, or every image
// it sent when that message sent none.
function refusedImages(turns: ChatTurn[], refused: ReadonlySet<string>): string[] {
  const send = imagesToSend(turns, refused);
  const lastUser = turns.filter((t) => t.role === "user").at(-1);
  const newest = (lastUser?.attachments ?? []).filter((a) => send.has(a.id)).map((a) => a.id);
  return newest.length ? newest : [...send];
}

// Whether a prompt sends any image to the model.
const hasImages = (prompt: BaseMessage[]) => prompt.some((m) => typeof m.content !== "string" && m.content.some((p) => p.type === "image_url"));

function card(values: Partial<S>): ConfirmCard {
  const match = values.match ?? null;
  return {
    match: match
      ? { externalKey: match.externalKey, url: match.url, title: match.title, author: match.author, preview: match.preview }
      : null,
    draft: values.goal as Goal,
  };
}

// The project's code, read through the GitHub App only when a tool first asks. No repo: no code reading.
function lazyCodeReader(env: Env, repo: string): CodeReader | null {
  if (!repo) return null;
  let reader: CodeReader | undefined;
  const get = () => (reader ??= codeReader(env, repo));
  return {
    read: (path) => get().read(path),
    search: (query) => get().search(query),
    prChecks: (n) => get().prChecks(n),
    failedChecks: (n) => get().failedChecks(n),
    prState: (n) => get().prState(n),
    rerunChecks: (n, which) => get().rerunChecks(n, which),
  };
}

// The chat's code reader: the one the deps give (null for none), or the project's repo read lazily.
const chatCode = (deps: Pick<ChatDeps, "env" | "project" | "code">): CodeReader | null =>
  deps.code === undefined ? lazyCodeReader(deps.env, deps.project.repo) : deps.code;

function buildGraph(deps: ChatDeps, chatId: string, out: ChatOutput, hooks: { onToken(t: string): void; onStatus(t: string): void }) {
  const { db, adapter, project } = deps;
  const judge = { ...judgeModule, ...deps.judge };
  const judgeDeps: JudgeDeps = { env: deps.env, db, project, tag: { chat: chatId }, model: deps.model, ledger: deps.ledger };
  const chatModel = (step: Step): Promise<BaseChatModel> =>
    deps.model
      ? deps.model(step)
      : makeChatModel(deps.env, { step, model: modelFor(step, project.settings), tag: { chat: chatId }, logPayloads: project.settings.logPayloads });
  const code = chatCode(deps);

  // Chat failures have no item; they're recorded item-less, with the chat, for Phil's developers.
  const logFailure = (step: string, err: unknown) => appendEvent(db, null, "chat_failed", { chatId, step, error: errorMessage(err) });

  return new StateGraph(ChatState)
    .addNode("converse", async (state: S): Promise<Partial<S>> => {
      const projectContext = await loadProjectContext(project);
      const mode = actionMode(project);
      const tools: ToolContext = {
        env: deps.env,
        db,
        project,
        adapter,
        code,
        chatId,
        mode,
        pickUp: deps.pickUp,
        revise: deps.revise,
        // Only the user's own messages: a key named there is a change target the user asked for, and
        // trusted mode applies changes to it without a tap. Phil's replies (which may repeat text from
        // tickets or code) never count.
        userText: state.messages.filter((m) => m.role === "user").map((m) => m.text),
        surfaced: [...state.surfaced],
        prsSeen: new Set(state.prsSeen),
        turnChanges: [],
      };
      const prsSeen = () => [...tools.prsSeen];
      const chatState = chatStateText(mode, state.surfaced, await changesThisChat(db, chatId));
      const model = modelFor("converse", project.settings);
      const refused = new Set(state.imagesRefused);
      let prompt: BaseMessage[] = [];
      let result: Awaited<ReturnType<typeof runToolLoop>>;
      try {
        prompt = await promptMessages(state.messages, projectContext, chatState, deps.env, db, refused);
        // One hold for the turn, settled with the turn's recorded cost (the row is written first).
        result = await withFactoryHold(
          deps.ledger ?? ledgerFor(deps.env),
          { model, inputChars: prompt.reduce((n, m) => n + messageChars(m), 0), who: { projectId: project.id, chatId } },
          async () => {
            const r = await runToolLoop(await chatModel("converse"), prompt, chatTools(tools), hooks);
            // One record for the turn, with the usage of every round summed.
            await recordModelCall(db, { chatId, step: "converse", model, ...r.usage });
            return { value: r, costUsd: r.usage.costUsd };
          },
        );
      } catch (err) {
        // The factory budget is reached: a fixed reply, no model call. Not a failure, so nothing is
        // logged, and the reply isn't kept in the conversation the model reads.
        if (err instanceof FactoryBudgetError) {
          out.reply = refusalText(err.refusal, "chat");
          return { goal: null, failed: true, surfaced: tools.surfaced, prsSeen: prsSeen() };
        }
        // A reply cut off part way isn't kept: the page drops what it showed when the error arrives.
        // Changes made before the failure are still reported.
        await logFailure("converse", err);
        if (tools.turnChanges.length) out.changes = await changesCard(db, chatId, tools.turnChanges);
        // No capability table: a provider that refuses the images says so in its error, and only a
        // prompt that held images can be refused for them. Only an error that says the model reads no
        // images sends the user to the settings; any other is about the image itself (its size).
        if (err instanceof FactoryBudgetUnavailableError) out.error = BUDGET_UNAVAILABLE_TEXT;
        else if (hasImages(prompt) && /image/i.test(errorMessage(err))) {
          out.error = IMAGE_CAPABILITY_ERROR.test(errorMessage(err)) ? IMAGE_REFUSAL_TEXT : IMAGE_TOO_BIG_TEXT;
          // The refused images are never sent again, so the next turn can go on without them.
          return { goal: null, failed: true, surfaced: tools.surfaced, prsSeen: prsSeen(), imagesRefused: refusedImages(state.messages, refused) };
        } else out.error = "I couldn't reply just now. Send that again and I'll pick it up.";
        return { goal: null, failed: true, surfaced: tools.surfaced, prsSeen: prsSeen() };
      }
      // Pending while anything in the chat waits for Apply, older rows included, with this turn's
      // applied changes shown after them; done only when nothing waits.
      if (tools.turnChanges.length) out.changes = await changesCard(db, chatId, tools.turnChanges);
      // The reply is the final text, sent whole: the out-of-lookups fallback is never streamed.
      out.reply = result.text;
      const turn: ChatTurn = { role: "assistant", text: result.text };
      let verdict: SettledGoal = { settled: false, goal: null };
      try {
        verdict = await judge.settleGoal(judgeDeps, projectContext, [...state.messages, turn]);
      } catch (err) {
        // The reply already went out, so keep it; an unsettled goal just waits for the next message. A
        // factory budget refusal isn't a failure: the chat says why, and nothing is logged.
        if (err instanceof FactoryBudgetError) out.error = refusalText(err.refusal, "chat");
        else await logFailure("record_goal", err);
      }
      return { messages: [turn], goal: verdict.goal, match: null, failed: false, surfaced: tools.surfaced, prsSeen: prsSeen() };
    })
    .addNode("listen", (): Partial<S> => {
      const answer = interrupt<string, MessageAnswer>("message");
      return { messages: [userTurn(answer)], failed: false };
    })
    .addNode("find_ticket", async (state: S): Promise<Partial<S>> => {
      const goal = state.goal as Goal;
      let candidates: Ticket[];
      try {
        const [found, recent] = await Promise.all([
          adapter.searchTickets(goal.title, { limit: SEARCH_LIMIT }),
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
        // The factory budget is reached: the chat says so (as converse does), and it isn't a failure.
        if (err instanceof FactoryBudgetError) {
          out.error = refusalText(err.refusal, "chat");
          return { goal: null, failed: true };
        }
        await logFailure("match_ticket", err);
        // Invalid output twice: no match. Filing a duplicate is a small mistake; a wrong match isn't.
        if (!(err instanceof JudgeError)) {
          out.error =
            err instanceof FactoryBudgetUnavailableError
              ? BUDGET_UNAVAILABLE_TEXT
              : "I couldn't check the project's tickets just now. Say \"try again\" and I'll look again.";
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
        return { messages: [userTurn(answer)], goal: null, match: null, choice: null, progress: NO_PROGRESS, failed: false };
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
          // A ticket already queued, being built or built isn't checked again (hand_off), so its comment
          // doesn't say it will be.
          const existing = await getItemByExternal(db, project.id, project.sourceKind, ticket.externalId);
          const queued = !existing || !PAST_TRIAGE.has(existing.state);
          const { id } = await adapter.postComment(ticket.externalId, agreedGoalComment(goal, { queued }));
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
      // An item past ready isn't sent back through triage; handOff says what the chat should tell the user.
      if (item.state !== "ready") {
        const said = await deps.handOff?.(item, state.progress.itemCreated, state.goal as Goal);
        if (said) out.reply = said;
      }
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

// Apply or Cancel on the changes card. Neither touches the graph: the rows live in chat_changes. Only
// the rows the card showed (`ids`) that are this chat's and still wait are acted on: a row proposed
// after the card was drawn, say by a turn still running, is one the user hasn't seen, and in trusted
// mode a row waits only because the user must see it first.
async function changesTurn(deps: ChatDeps, chatId: string, action: "apply" | "cancel", ids: string[]): Promise<ChatOutput> {
  const { db, project } = deps;
  if (action === "cancel") {
    await cancelRows(db, chatId, ids);
    return { changes: await changesCard(db, chatId, []) };
  }
  const shown = (await pendingChanges(db, chatId)).filter((r) => ids.includes(r.id));
  const rows = await applyRows(
    {
      db,
      adapter: deps.adapter,
      pickUp: deps.pickUp,
      revise: deps.revise,
      chatId,
      projectId: project.id,
      sourceKind: project.sourceKind,
      code: chatCode(deps),
    },
    shown,
  );
  // A failed row keeps the card open, with its error, so Apply can retry it; so does a row not on the
  // tapped card that still waits.
  return { changes: await changesCard(db, chatId, rows) };
}

/**
 * Runs one chat turn: a message, the tap on the confirm card, or Apply / Cancel on the changes card.
 * Reply tokens go to onToken as they stream, and a line for each tool call to onStatus. A confirm is
 * accepted only while the chat shows its card; a confirm on a filed chat (a double tap or a replay)
 * returns the filed item again and does nothing else. A message after filing carries the chat on.
 */
export async function runChatTurn(
  deps: ChatDeps,
  chatId: string,
  input: ChatInput,
  onToken: (token: string) => void,
  onStatus: (text: string) => void = () => undefined,
): Promise<ChatOutput> {
  const { db } = deps;
  const chat = await getChat(db, chatId);
  if (!chat || chat.projectId !== deps.project.id) return { error: "I can't find that chat on this project." };
  if ("changes" in input) return changesTurn(deps, chatId, input.changes, input.ids);
  if (chat.state === "filed" && "confirm" in input) return { filed: await filedItem(db, chat.itemId) };

  const out: ChatOutput = {};
  const graph = buildGraph(deps, chatId, out, { onToken, onStatus });
  const config = threadConfig(chatId);
  const { snapshot, waiting, stalledAfterTap } = await threadState(graph, chatId);
  // While filing is under way (the card waits for another tap, or a run stopped after one) and it has
  // created a ticket or posted a comment, the chat is bound to that ticket: new text would reopen the
  // goal under it, so it's refused and the graph stays where it is. Once filing is done it's not.
  const progress = (snapshot.values as Partial<S>).progress;
  const filing = waiting === "confirm" || stalledAfterTap;
  if ("text" in input && filing && progress?.ticket && hasSideEffect(progress)) {
    return { error: `This chat already filed ${progress.ticket.externalKey}; start a new chat` };
  }
  if ("confirm" in input) {
    if (chat.state !== "confirm") return { error: "There's nothing to confirm yet." };
    // A run that threw after the last tap (the database, in hand_off) carries on from where it stopped.
    if (stalledAfterTap) await graph.invoke(null, config);
    else if (waiting === "confirm") await graph.invoke(new Command({ resume: { choice: input.confirm } }), config);
    else return { error: "There's nothing to confirm yet." };
  } else {
    // A message of only files is titled by the first file's name.
    const title = input.text.trim() || input.attachments?.[0]?.name || "";
    if (chat.title === NEW_CHAT_TITLE && title) await setChat(db, chatId, { title: title.slice(0, TITLE_CHARS) });
    const answer: MessageAnswer = { text: input.text, ...(input.attachments?.length ? { attachments: input.attachments } : {}) };
    if (waiting === "confirm") await graph.invoke(new Command({ resume: answer }), config);
    else if (waiting === "listen") await graph.invoke(new Command({ resume: answer }), config);
    // A new thread, a filed one (its run reached END), or one whose last run stopped part way before
    // filing had a side effect: start a run with the message. The conversation is kept; the goal and
    // filing start over, so the next filing can't mistake the last one's ticket for its own.
    else {
      await graph.invoke(
        { messages: [userTurn(answer)], goal: null, match: null, choice: null, progress: NO_PROGRESS },
        config,
      );
    }
  }

  const after = await threadState(graph, chatId);
  if (after.waiting === "confirm") {
    out.confirm = card(after.snapshot.values as Partial<S>);
    await setChat(db, chatId, { state: "confirm" });
  } else if (after.waiting === "listen" && chat.state !== "open") {
    // A filed chat that carries on is open again; it keeps its itemId, so the page still shows the filed ticket.
    await setChat(db, chatId, { state: "open" });
  }
  return out;
}

// The chat's graph for reading or editing its thread outside a turn: it runs no node, so it never touches
// the ticket system, the code or the model.
function threadGraph(deps: Pick<ChatDeps, "env" | "db" | "project">, chatId: string): Graph {
  const unused = async () => {
    throw new Error("this graph runs no node");
  };
  return buildGraph({ ...deps, adapter: {} as TicketAdapter, pickUp: unused, revise: unused, code: null }, chatId, {}, {
    onToken: () => undefined,
    onStatus: () => undefined,
  });
}

/**
 * Adds Phil's line to the chat's conversation from outside a turn: a background run (a revision) reporting
 * back to the chat that asked. `id` names the report, so one sent again adds nothing. True if the line was
 * added; false when the chat is gone (or another project's), or the report with that id is there already.
 */
export async function appendAssistantTurn(deps: Pick<ChatDeps, "env" | "db" | "project">, chatId: string, text: string, id?: string): Promise<boolean> {
  if (!chatId) return false;
  const chat = await getChat(deps.db, chatId);
  if (!chat || chat.projectId !== deps.project.id) return false;
  const graph = threadGraph(deps, chatId);
  const { snapshot, waiting } = await threadState(graph, chatId);
  const messages = (snapshot.values as Partial<S>).messages ?? [];
  if (id !== undefined && messages.some((m) => m.id === id)) return false;
  const turn: ChatTurn = { role: "assistant", text, ...(id !== undefined ? { id } : {}) };
  const config = threadConfig(chatId);
  await graph.updateState(config, { messages: [turn] });
  // The update drops the wait the thread was at (listen, or the confirm card) but leaves its node next. Run
  // that node again: all it does is wait, so the thread waits where it did, and the next turn resumes it.
  if (waiting !== null) {
    const after = await graph.getState(config);
    if (after.next.length === 1 && after.next[0] === waiting) {
      try {
        await graph.invoke(null, config);
      } catch (err) {
        // For Phil's developers: the line is kept, but the thread may no longer wait where it did. The
        // caller's own handling (a best-effort report) still applies.
        console.warn("chat.append_reinterrupt_failed", { chatId, error: errorMessage(err) });
        throw err;
      }
    }
    // For Phil's developers: the line is kept, but the thread no longer waits where it did.
    else console.warn("chat.append_unexpected_next", { chatId, waiting, next: after.next });
  }
  return true;
}

// The most of an agent's summary (or a failure's reason) a chat report quotes.
const REPORT_TEXT_CHARS = 1000;

// Agent or third-party text inside one of Phil's chat sentences: one plain line (no Markdown, tags or link
// targets, as a ticket's preview is shown), without the full stop the sentence closes with.
function inSentence(text: string): string {
  return plainPreview(text, REPORT_TEXT_CHARS).replace(/[.!?…]+$/, "");
}

/** What the chat that asked a revision hears when its PR merged or closed first (the revision is dropped). */
export function revisionDroppedReport(prNumber: number, merged: boolean): string {
  return `PR #${prNumber} was ${merged ? "merged" : "closed"}, so I dropped the revision.`;
}

/** What the chat that asked a revision hears when it pauses on its own budget. */
export function revisionBudgetReport(prNumber: number): string {
  return `The revision of PR #${prNumber} is waiting on its budget.`;
}

/** What the chat that asked a revision hears when it pauses to ask a question. The question is the agent's: untrusted. */
export function revisionAskReport(prNumber: number, question: string): string {
  // Quoted as other agent text is (one plain line), keeping its own closing mark.
  return `The revision of PR #${prNumber} is asking: ${plainPreview(question, REPORT_TEXT_CHARS)} Answer it on the item page.`;
}

/**
 * What the chat that asked a revision hears when it ends (the spec's table). The agent's summary is
 * untrusted: it is quoted as plain text. An empty commit has no summary; the instruction stands in.
 */
export function revisionChatReport(ended: RevisionEnded): string {
  const byPr = revisionStoppedByPr(ended);
  if (byPr) return revisionDroppedReport(ended.prNumber, byPr === "merged");
  switch (ended.outcome) {
    case "pushed":
      return `Pushed \`${(ended.sha ?? "").slice(0, 7)}\` to PR #${ended.prNumber}: ${inSentence(ended.summary || instructionLine(ended.instruction))}. CI will rerun.`;
    case "no_changes":
      return `The agent found nothing to change for ${inSentence(instructionLine(ended.instruction))}.`;
    case "failed":
      return `The revision of PR #${ended.prNumber} failed: ${inSentence(ended.reason ?? "unknown")}.`;
    case "stopped":
      return revisionStoppedReport(ended.prNumber);
  }
}

/** What the chat that asked a revision hears when it is stopped, under way or still waiting for the slot. */
export function revisionStoppedReport(prNumber: number): string {
  return `The revision of PR #${prNumber} was stopped.`;
}

/** The chat rebuilt from its thread's checkpoint, for a page that (re)connects. */
export async function chatHistory(deps: Pick<ChatDeps, "env" | "db" | "project">, chatId: string): Promise<ChatHistory> {
  const chat = await getChat(deps.db, chatId);
  if (!chat || chat.projectId !== deps.project.id) return { messages: [] };
  const graph = threadGraph(deps, chatId);
  const { snapshot, waiting } = await threadState(graph, chatId);
  const values = snapshot.values as Partial<S>;
  const history: ChatHistory = { messages: values.messages ?? [] };
  const pending = await pendingChanges(deps.db, chatId);
  if (pending.length) history.changes = { mode: "pending", rows: pending };
  if (waiting === "confirm") history.confirm = card(values);
  // A chat that filed a ticket shows it, also once the conversation has carried on.
  if (chat.itemId) {
    const filed = await filedItem(deps.db, chat.itemId);
    if (filed) history.filed = filed;
  }
  return history;
}
