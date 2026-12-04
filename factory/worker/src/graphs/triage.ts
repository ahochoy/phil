// The triage graph: one thread per item (`item:<id>`). Each pass loads the ticket, sorts its path (the
// `triage` node), checks readiness, then either queues it or posts the questions and pauses until someone replies.
//
//   START → load_ticket → triage → readiness ─┬─ ready ──→ queue → END
//                ↑                            └─ not ready → ask → wait (interrupt)
//                └──────────────── resume "recheck" ───────────────────┘
//
// `ask` posts and `wait` interrupts. They are separate nodes because LangGraph reruns an interrupted
// node from its start on resume: `wait` does nothing but interrupt, so resuming never posts twice.
//
// Failures end the pass without interrupting, so the thread is never left paused mid-node: a
// JudgeError restores the item's state and records `check_failed` (no automatic retry, to protect
// spend); a failed post leaves the item `checking`, records `post_failed`, and runTriage then throws
// PostFailedError, so the alarm backs off and retries it like any other triage error. The next
// runTriage starts a fresh pass.
import "../langgraph-runtime";
import { Annotation, Command, END, START, StateGraph, interrupt } from "@langchain/langgraph";
import type { LedgerPort } from "../budget/ledger";
import { D1CheckpointSaver } from "../checkpoint/d1-saver";
import { questionsComment, queuedComment } from "../comments";
import { loadProjectContext } from "../context";
import {
  type Item,
  type ItemState,
  type Path,
  type Project,
  appendEvent,
  getItem,
  listEvents,
  philCommentIds,
  setItem,
} from "../db/repo";
import type { SqlDb } from "../db/sql";
import type { Env } from "../env";
import * as judgeModule from "../judge/judge";
import { JudgeError, type JudgeDeps } from "../judge/judge";
import type { Ticket, TicketAdapter } from "../tickets/types";

export type TriageDeps = {
  env: Env;
  db: SqlDb;
  project: Project;
  item: Item;
  adapter: TicketAdapter;
  // Tests replace judgement calls here.
  judge?: Partial<typeof import("../judge/judge")>;
  // Phil's author IDs on this ticket system; their comments are left out of the ticket text.
  philAuthorIds: Set<string>;
  // The factory budget the judgement calls hold money with; unset, the Ledger (JudgeDeps.ledger).
  ledger?: LedgerPort;
};

// What the item looked like when the pass began, so a failed judgement can put it back.
type Before = { state: ItemState; path: Path | null; pathReasons: string[] };

type AgreedGoal = { title: string; body: string };

// The goal from the item's latest `chat_goal` event (appended when chat hands the item off).
async function latestChatGoal(db: SqlDb, itemId: string): Promise<AgreedGoal | null> {
  const goal = (await listEvents(db, itemId)).filter((e) => e.kind === "chat_goal").at(-1)?.detail;
  return typeof goal?.title === "string" && typeof goal.body === "string" ? { title: goal.title, body: goal.body } : null;
}

const TriageState = Annotation.Root({
  itemId: Annotation<string>(),
  before: Annotation<Before>(),
  openQuestions: Annotation<string[]>(),
  philCommentIds: Annotation<string[]>(),
  ticket: Annotation<Ticket | null>(),
  path: Annotation<Path | null>(),
  ready: Annotation<boolean>(),
  questions: Annotation<string[]>(),
  // The readiness verdict's one-line summary, for the queued comment.
  summary: Annotation<string>(),
  // The goal the project owner agreed with Phil in chat (the item's latest `chat_goal`), if any.
  agreedGoal: Annotation<AgreedGoal | null>(),
  // Set when a step failed and the pass ends early.
  failed: Annotation<boolean>(),
  // Set, with `failed`, when the failure was posting a comment: runTriage throws PostFailedError.
  postError: Annotation<string | null>(),
});
type S = typeof TriageState.State;

const RECHECK = "recheck";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function buildGraph(deps: TriageDeps) {
  const { db, adapter, project } = deps;
  const judge = { ...judgeModule, ...deps.judge };
  const itemId = deps.item.id;

  const judgeDeps = (state: S): JudgeDeps => ({
    env: deps.env,
    db,
    project,
    tag: { item: itemId },
    phil: { authorIds: deps.philAuthorIds, commentIds: new Set(state.philCommentIds) },
    ledger: deps.ledger,
  });

  // Ends the pass after a failed judgement: the item goes back to how the pass found it, path
  // included, so a failed re-check can't change what the web app shows without a comment on the ticket.
  const judgeFailed = async (state: S, err: JudgeError): Promise<Partial<S>> => {
    const { before } = state;
    await setItem(db, itemId, { state: before.state, path: before.path, pathReasons: before.pathReasons });
    await appendEvent(db, itemId, "check_failed", { step: err.step, error: err.message });
    return { failed: true };
  };

  // Posts one comment and records its ID. On failure, records `post_failed` and returns the state that
  // ends the pass as a post failure.
  const post = async (body: string, purpose: "questions" | "queued"): Promise<Partial<S> | null> => {
    let id: string;
    try {
      ({ id } = await adapter.postComment(deps.item.externalId, body));
    } catch (err) {
      const error = errorMessage(err);
      await appendEvent(db, itemId, "post_failed", { purpose, error });
      return { failed: true, postError: `posting the ${purpose} comment failed: ${error}` };
    }
    await appendEvent(db, itemId, "comment_posted", { commentId: id });
    return null;
  };

  return new StateGraph(TriageState)
    .addNode("load_ticket", async (): Promise<Partial<S>> => {
      // Read the item fresh: a resumed thread must see the questions the last pass asked.
      const item = await getItem(db, itemId);
      if (!item) throw new Error(`item ${itemId} not found`);
      const ticket = await adapter.getTicket(item.externalId);
      return {
        itemId,
        before: { state: item.state, path: item.path, pathReasons: item.pathReasons },
        openQuestions: item.openQuestions,
        philCommentIds: [...(await philCommentIds(db, itemId))],
        agreedGoal: await latestChatGoal(db, itemId),
        ticket,
        path: null,
        ready: false,
        questions: [],
        summary: "",
        failed: false,
        postError: null,
      };
    })
    .addNode("triage", async (state: S): Promise<Partial<S>> => {
      let result: judgeModule.Triage;
      try {
        result = await judge.triage(judgeDeps(state), state.ticket as Ticket, await loadProjectContext(project));
      } catch (err) {
        if (err instanceof JudgeError) return judgeFailed(state, err);
        throw err;
      }
      await setItem(db, itemId, { state: "checking", path: result.path, pathReasons: result.reasons });
      await appendEvent(db, itemId, "triaged", { path: result.path, reasons: result.reasons });
      return { path: result.path };
    })
    .addNode("readiness", async (state: S): Promise<Partial<S>> => {
      let result: judgeModule.Readiness;
      try {
        result = await judge.readiness(
          judgeDeps(state),
          state.ticket as Ticket,
          await loadProjectContext(project),
          state.path as Path,
          state.openQuestions,
          state.agreedGoal ?? undefined,
        );
      } catch (err) {
        if (err instanceof JudgeError) return judgeFailed(state, err);
        throw err;
      }
      await appendEvent(db, itemId, "checked", {
        ready: result.ready,
        questions: result.questions,
        missing: result.missing,
        summary: result.summary ?? "",
      });
      return { ready: result.ready, questions: result.questions, summary: result.summary ?? "" };
    })
    // `ask` and `queue` post, then record. A crash after the post returns but before the node's
    // checkpoint is written reruns the node on the next pass and posts again.
    .addNode("ask", async (state: S): Promise<Partial<S>> => {
      const failure = await post(questionsComment(state.questions), "questions");
      if (failure) return failure;
      await setItem(db, itemId, { state: "waiting", openQuestions: state.questions });
      await appendEvent(db, itemId, "asked", { questions: state.questions });
      return {};
    })
    .addNode("wait", (): Partial<S> => {
      // Reruns from here on resume; it holds no side effects, so that's safe.
      interrupt(RECHECK);
      return {};
    })
    .addNode("queue", async (state: S): Promise<Partial<S>> => {
      const ticket = state.ticket as Ticket;
      const failure = await post(queuedComment(state.path as Path, state.summary || ticket.title), "queued");
      if (failure) return failure;
      await setItem(db, itemId, { state: "ready", openQuestions: [] });
      await appendEvent(db, itemId, "ready", { path: state.path });
      return {};
    })
    .addEdge(START, "load_ticket")
    .addEdge("load_ticket", "triage")
    .addConditionalEdges("triage", (s: S) => (s.failed ? END : "readiness"), ["readiness", END])
    .addConditionalEdges("readiness", (s: S) => (s.failed ? END : s.ready ? "queue" : "ask"), ["queue", "ask", END])
    .addConditionalEdges("ask", (s: S) => (s.failed ? END : "wait"), ["wait", END])
    .addEdge("wait", "load_ticket")
    .addEdge("queue", END)
    .compile({ checkpointer: new D1CheckpointSaver(db) });
}

/**
 * Thrown by runTriage when the pass ended because Phil's comment couldn't be posted (`post_failed` is
 * already recorded). The alarm treats it like any other triage error: back off, then park.
 */
export class PostFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostFailedError";
  }
}

/**
 * Runs one triage pass for the item and returns its resulting state. Throws PostFailedError when a
 * comment couldn't be posted. A thread paused at `wait` is
 * resumed with "recheck" (back to load_ticket); any other thread (new, finished, or ended by a
 * failure) starts a fresh pass from load_ticket.
 */
export async function runTriage(deps: TriageDeps): Promise<ItemState> {
  const graph = buildGraph(deps);
  const config = { configurable: { thread_id: deps.item.threadId } };
  const snapshot = await graph.getState(config);
  const paused = snapshot.tasks.some((t) => t.interrupts.length > 0);
  // A fresh pass needs a non-empty input: LangGraph rejects an input that writes no channel.
  const result = await graph.invoke(paused ? new Command({ resume: RECHECK }) : { itemId: deps.item.id }, config);
  if (result.postError) throw new PostFailedError(result.postError);
  const item = await getItem(deps.db, deps.item.id);
  if (!item) throw new Error(`item ${deps.item.id} not found`);
  return item.state;
}
