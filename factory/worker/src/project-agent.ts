// The ProjectAgent: one Durable Object per project (named by the project ID). It serializes everything
// about the project's tickets: webhook events (handleEvent), pausing (setPaused), the coalescing
// alarm that runs the triage graph, and the project's build slot (builds.ts): an item triage finds
// ready is queued and built, one at a time.
//
// Event handling, after routing, dedup, the loop guard, ignoring comments, edits and mentions from bots,
// and ignoring untrusted actors (logged as `untrusted_mention`, or `untrusted_event` for edited,
// labeled, reopened and moved; an untrusted closed, deleted or unlabeled still drops):
//   labeled phil    new ticket → item at `checking`, `entered`, wake; dropped item → revive
//   unlabeled phil  drop (Linear re-reads the labels first, since the removed label's name is inferred);
//                   an item Phil is working on (WORKING_STATES) is stopped (builds.stopWork) and the ticket
//                   told why (onUnlabeled)
//   closed          drop, whatever the state but merged (its work is done: left alone); one Phil is working
//                   on is stopped and the ticket told, after a pr_open item's PR is looked at (onClosed: a
//                   merged PR is the merge, not a stop). Unlabelled and deleted leave a merged item alone too.
//   deleted         as closed, with nothing said and the ticket's pending updates set aside (onDeleted)
//   moved           building or pr_open: Stop work keeping the status, unless the move is Phil's own, a
//                   bot's or an integration following the PR (onMoved)
//   reopened        dropped item still labelled phil → revive. Reopened or moved, a close GitHub couldn't
//                   settle yet (closedCheck) is forgotten
//   commented/edited  on a triaging/checking/waiting item → wake; on a building item → a nudge for its
//                   run, marked as from the ticket (readiness isn't run again)
//   mention         dropped item → revive if open and labelled; otherwise classify and reply, wake, or
//                   on a building item nudge its run (see onMention)
//
// "Wake" sets items.pending_since to now (the LAST waking event) and arms the alarm. The alarm runs an
// item once now >= pending_since + COALESCE_MS, so a burst of comments produces one pass. A pass that
// throws backs off (RETRY_DELAYS_MS) and, after too many in a row, parks the item.
//
// The factory budget: a pass the Ledger refuses records `budget_wait` and waits, not pending, under the
// storage key `budgetWait:<itemId>`; a build that doesn't fit doesn't start (builds.ts). When the budget
// frees, the Ledger calls budgetReleased: paused runs resume, the slot is filled, and waiting items wake.
// A mention is never refused; one whose classification found the Ledger unreachable is kept and
// classified again from the alarm, with backoff (deferMention).
//
// Ticket sync: the project's queue of ticket writes (db/ticket-updates.ts) is delivered here and only here
// (ticket-sync/delivery.ts), on a poke (deliverTicketUpdates) and first thing on every alarm, also while
// the project is paused. The alarm is armed for the next update due.
//
// Stop work (stopWork, from the item's Stop dialog): the run ends, the item is `stopped` (kept in Phil's queue)
// or `dropped`, and the ticket gets the chosen status, loses Phil's labels and hears the reason (builds.ts).
//
// Phil's PRs: a merge or close comes from the GitHub webhook (handlePrEvent) or, in case one is missed, from
// the safety check (ticket-sync/pr.ts), which asks GitHub every PR_CHECK_MS while the project has a PR not
// yet recorded merged or closed (storage `prCheckAt`), also while paused. Both go through prClosed, which
// records a PR once; what it queued is delivered at once.
//
// Chat: the web app opens a WebSocket here (fetch, then the hibernation API's webSocketMessage). Each
// chat message runs the chat graph through the same serial chain; a filed chat hands its item to triage
// through the same lifecycle (new item → `entered`, known item → `revived`) and pause handling, and so
// does the chat's pick_up of an existing ticket. Chat
// comes from the web app behind Cloudflare Access, as the project's owner, so there's no trust check.
// A reply streams to the socket that asked; the turn never depends on that socket staying open.
// A revision asked for in a chat reports back to it (reportToChat): how it ended, a pause on its budget, or
// its PR merging or closing first. The report joins the chat's conversation and goes to the pages open on
// that chat as a `reply` naming it.
import "./langgraph-runtime";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { BUDGET_UNAVAILABLE_TEXT, FactoryBudgetError, FactoryBudgetUnavailableError, ledgerFor } from "./budget/hold";
import type { LedgerPort } from "./budget/ledger";
import * as builds from "./builds";
import { MAX_ATTACHMENTS, SWEEP_ALARM_DELAY_MS, sweepUnsentAttachments } from "./chat/attachments";
import { type ChangesCard, closedRefusal } from "./chat/changes";
import { otherComment, retryComment, statusComment, untrackedComment } from "./comments";
import {
  type AttachmentRef,
  type Item,
  type ItemState,
  type Project,
  type Run,
  type Step,
  WORKING_STATES,
  appendEvent,
  claimAttachments,
  findRunsByPr,
  getItem,
  getItemByExternal,
  getProject,
  itemAttention,
  latestRun,
  listEvents,
  listProjectRuns,
  philCommentIds,
  openPrRuns,
  recordDelivery,
  setItem,
  updateProject,
  upsertItem,
} from "./db/repo";
import { type SqlDb, d1Sql } from "./db/sql";
import { enqueueTicketUpdates, nextDueAt, retryFailedUpdates, supersedeForwardStatusesStatement, supersedePending } from "./db/ticket-updates";
import type { Env } from "./env";
import {
  type ChatDeps,
  type ChatHistory,
  type ChatInput,
  type ConfirmCard,
  type FiledItem,
  appendAssistantTurn,
  chatHistory,
  revisionAskReport,
  revisionBudgetReport,
  revisionChatReport,
  revisionDroppedReport,
  revisionStoppedReport,
  runChatTurn,
} from "./graphs/chat";
import { runTriage } from "./graphs/triage";
import * as judgeModule from "./judge/judge";
import { describeError } from "./model/client";
import { type NotifyEvent, notifierFor, notify } from "./notify/notifier";
import type { RevisionEnded } from "./run/contract";
import { type PrClient, githubPrClient } from "./run/github-pr";
import { deliverDue } from "./ticket-sync/delivery";
import { type TicketSyncSettings, resolveTicketSync } from "./ticket-sync/mapping";
import { ticketEndedUpdates } from "./ticket-sync/events";
import { type ClosedCheck, checkOpenPrs, closedTicketPr, prClosed } from "./ticket-sync/pr";
import { githubAdapter } from "./tickets/github";
import { linearAccessToken, linearAdapter } from "./tickets/linear";
import type { PrEvent, Ticket, TicketAdapter, TicketEvent, TicketStatus } from "./tickets/types";

/** How long after the last waking event the alarm waits before running an item. */
export const COALESCE_MS = 120_000;
// A failed build pump is retried from the alarm after this, doubling each time in a row, up to the max.
const PUMP_RETRY_MS = 60_000;
const PUMP_RETRY_MAX_MS = 30 * 60_000;
const PHIL_LABEL = "phil";
const ACTIVE_STATES: ReadonlySet<Item["state"]> = new Set(["triaging", "checking", "waiting"]);
// A build ran and ended: only Retry, on the item page, starts another (not a mention, nor a chat).
const BUILD_ENDED: ReadonlySet<Item["state"]> = new Set(["pr_open", "failed", "stopped", "merged"]);
const ERROR_CHARS = 500;
// Storage keys of items whose triage pass the factory budget refused: `budgetWait:<itemId>`.
const BUDGET_WAIT = "budgetWait:";
// The most keys one storage.delete call takes.
const STORAGE_BATCH = 128;
// The PR safety check: when it runs next (storage key), and how often while a Phil PR is open.
const PR_CHECK_AT = "prCheckAt";
const PR_CHECK_MS = 15 * 60_000;
// A ticket closed while its item's PR was open, when GitHub couldn't be asked whether the PR merged:
// `closedCheck:<itemId>`, settled by the next PR safety check.
const CLOSED_CHECK = "closedCheck:";
// What the ticket hears when it ends Phil's work.
const ENDED_COMMENTS = {
  closed: "Stopped because the ticket was closed.",
  unlabeled: "Stopped because the phil label was removed.",
} as const;

/** The ticket adapter for a project's source. Linear fetches (or reuses) the app-actor token. */
export async function adapterFor(env: Env, project: Project): Promise<TicketAdapter> {
  if (project.sourceKind === "github") return githubAdapter(env, project.sourceRef);
  return linearAdapter(env, await linearAccessToken(env), {
    teamId: project.sourceParentRef ?? project.sourceRef,
    projectId: project.sourceParentRef ? project.sourceRef : undefined,
  });
}

/**
 * Test seam. Tests set these on the instance through `runInDurableObject`; production leaves them unset.
 * - adapter: replaces adapterFor
 * - judge: replaces judgement calls (classifyMention here, the path call and readiness in the triage graph)
 * - now: the clock used for pending_since and the alarm
 */
export type AgentHooks = {
  adapter?: (project: Project) => TicketAdapter;
  judge?: Partial<typeof judgeModule>;
  // Replaces the model behind each chat step.
  model?: (step: Step) => Promise<BaseChatModel>;
  now?: () => number;
  // Replaces the D1 wrapper, so tests can inject write failures.
  db?: SqlDb;
  // Replaces the RunAgent stub for a run.
  runAgent?: (runId: string) => builds.RunAgentStub;
  // Replaces the GitHub client a retry asks whether a closed pull request was merged, and the PR safety
  // check asks for each open PR's state.
  github?: PrClient;
  // Replaces the factory budget's Ledger for Phil's own model calls (triage, mentions, chat).
  ledger?: LedgerPort;
  // Replaces the notifier (the ticket_sync_failed email).
  notify?: (e: NotifyEvent) => Promise<unknown>;
};

// The team's ticket statuses, kept in storage under `ticketStatuses` for an hour.
const TICKET_STATUSES = "ticketStatuses";
const TICKET_STATUSES_TTL_MS = 3600_000;
type CachedStatuses = { at: number; statuses: TicketStatus[] };
const STATUSES_UNREADABLE = "Phil couldn't read this ticket's statuses. Try again.";
const TEAM_STATUSES_UNREADABLE = "Phil couldn't read the team's statuses. Try again.";
// A ticket update still due after a delivery pass (more were due than one pass takes, or settling it
// failed) is tried again this long after, not at once, so a failing database can't spin the alarm.
const DELIVERY_AGAIN_MS = 30_000;

// After the nth consecutive triage error, the next attempt waits RETRY_DELAYS_MS[n - 1]. One more
// error after the last delay parks the item until a trusted pick_up or recheck mention.
const RETRY_DELAYS_MS = [2, 4, 8, 16, 32].map((minutes) => minutes * 60_000);

// Mentions whose classification found the Ledger unreachable, kept to classify again:
// `mentionRetry:<deliveryId>`. `tries`: failed in a row so far; `at`: when it is next due.
const MENTION_RETRY = "mentionRetry:";
type MentionRetry = { event: TicketEvent; firstAt: number; tries: number; at: number };
// A mention the Ledger still can't check this long after it came is given up (mention_failed).
const MENTION_GIVE_UP_MS = 24 * 3600_000;
// Events that end a run of triage errors: a pass that finished (asked, ready, or ended on a recorded
// check_failed), or an un-park. Mid-pass events (`triaged`, `checked`) don't: a pass that triages and
// then throws in readiness (a provider 429 or timeout) is still a failed pass. Nor does `post_failed`:
// runTriage throws PostFailedError after it, so a post failure is a triage error and backs off.
const ERROR_RUN_RESETS = new Set(["asked", "ready", "check_failed", "unparked"]);

function errorMessage(err: unknown): string {
  return describeError(err).slice(0, ERROR_CHARS);
}

const MAX_CHAT_TEXT = 20_000;
// Far more rows than a card holds; a bound on what a message may carry.
const MAX_CARD_ROWS = 500;

/** What the chat page sends over the socket. */
export const ChatClientMessage = z.discriminatedUnion("type", [
  // The text may be empty when files come with it. The attachment ids are the ones the upload API returned.
  z
    .object({
      type: z.literal("user"),
      chatId: z.string().min(1),
      text: z.string().trim().max(MAX_CHAT_TEXT),
      attachments: z.array(z.string().uuid()).max(MAX_ATTACHMENTS).optional(),
    })
    .refine((m) => m.text.length > 0 || (m.attachments?.length ?? 0) > 0),
  z.object({ type: z.literal("confirm"), chatId: z.string().min(1), choice: z.enum(["use", "file_new"]) }),
  z.object({ type: z.literal("history"), chatId: z.string().min(1) }),
  // The ids of the rows the card showed: Apply and Cancel touch only those, never a row proposed since.
  z.object({
    type: z.literal("changes"),
    chatId: z.string().min(1),
    action: z.enum(["apply", "cancel"]),
    ids: z.array(z.string().min(1)).min(1).max(MAX_CARD_ROWS),
  }),
]);
export type ChatClientMessage = z.infer<typeof ChatClientMessage>;

/**
 * What the agent sends back. `status` is a line while a tool runs; it means the tokens streamed so far
 * were a preamble, not the reply. `error` covers bad messages and failed turns; the page shows its text.
 * A `reply` with a `chatId` isn't a turn's: it is a background run's report into that chat.
 */
export type ChatServerMessage =
  | { type: "token"; text: string }
  | { type: "status"; text: string }
  | { type: "reply"; text: string; chatId?: string }
  | ({ type: "changes" } & ChangesCard)
  | ({ type: "confirm" } & ConfirmCard)
  | { type: "filed"; item: FiledItem }
  | ({ type: "history" } & ChatHistory)
  | { type: "error"; message: string };

// A short key for a text (FNV-1a, hex), for report ids that must tell two texts apart.
function textKey(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

// What a chat socket keeps (serializeAttachment): the chat its page last spoke for.
type SocketChat = { chatId: string };

// Sending to a socket the page has closed throws; the turn carries on regardless.
function send(ws: WebSocket, message: ChatServerMessage): void {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // The page went away. It rebuilds the chat from history when it reconnects.
  }
}

function hasPhilLabel(labels: string[]): boolean {
  return labels.some((label) => label.toLowerCase() === PHIL_LABEL);
}

export class ProjectAgent extends DurableObject<Env> {
  hooks: AgentHooks = {};
  // Every entry point runs through this chain, one at a time, so an event never lands in the middle
  // of a triage pass (a drop can't be overwritten by the pass that was running).
  private chain: Promise<unknown> = Promise.resolve();

  /** Handles one normalized webhook event for the project. Task 11 routes events here. */
  handleEvent(projectId: string, event: TicketEvent): Promise<void> {
    return this.serial(() => this.onEvent(projectId, event));
  }

  /** Pauses or resumes the project. Resuming wakes every live item with a reply received while paused. */
  setPaused(projectId: string, paused: boolean): Promise<void> {
    return this.serial(() => this.onPaused(projectId, paused));
  }

  /**
   * A run of the project gave up the build slot (it paused or ended). Not a count: the slot is
   * rescanned and filled if free. A revision run's ending comes with how it ended (`ended`), which is
   * handled first (onRevisionEnded); the RunAgent sends it again until this returns, so its handling is
   * safe to repeat.
   */
  runFinished(projectId: string, ended?: RevisionEnded): Promise<void> {
    return this.onBuilds(projectId, async (d) => {
      if (ended) await this.onRevisionEnded(d, projectId, ended);
      else await this.reportRevisionPauses(projectId);
      // The chat reports never throw (reportToChat), so the slot is always filled.
      await builds.pumpBuilds(d, projectId);
    });
  }

  /**
   * A revision run ended: its request is forgotten and the ticket told how it went (builds.endRevision),
   * and the chat that asked hears it too (`ended.chatId` names it, even when a report sent again finds the
   * request already forgotten). The report is keyed by the run, so one sent again adds nothing.
   */
  private async onRevisionEnded(d: builds.BuildDeps, projectId: string, ended: RevisionEnded): Promise<void> {
    await builds.endRevision(d, projectId, ended);
    await this.reportToChat(projectId, ended.chatId, revisionChatReport(ended), `revision:${ended.runId}:ended`, { runId: ended.runId, itemId: ended.itemId });
  }

  // A run gave up the slot without ending: a paused revision tells the chat that asked (its pause sends no
  // email and no ticket comment). A pause on its own budget is keyed by the budget it reached, so a pause
  // after a raise is told again; a question (or the factory budget) by the round it paused at and what it
  // says. The same pause is told once.
  private async reportRevisionPauses(projectId: string): Promise<void> {
    let paused: Run[];
    try {
      paused = (await listProjectRuns(this.db, projectId, ["needs_you"])).filter((r) => r.kind === "revision");
    } catch (err) {
      console.error("revision.chat_report_failed", { projectId, error: errorMessage(err) });
      return;
    }
    for (const run of paused) {
      const where = { runId: run.id, itemId: run.itemId };
      let request: builds.RevisionRequest | undefined;
      try {
        request = await builds.revisionRequest(this.ctx.storage, run.itemId);
      } catch (err) {
        console.error("revision.chat_report_failed", { ...where, error: errorMessage(err) });
        continue;
      }
      if (!request || run.prNumber === null) continue;
      if (run.questionKind === "budget") {
        await this.reportToChat(projectId, request.chatId, revisionBudgetReport(run.prNumber), `revision:${run.id}:budget:${run.budgetUsd}`, where);
      } else if (run.questionKind === "factory_budget") {
        await this.reportToChat(projectId, request.chatId, revisionBudgetReport(run.prNumber), `revision:${run.id}:factory_budget:${run.round}`, where);
      } else if (run.questionKind === "ask" && run.question) {
        const id = `revision:${run.id}:ask:${run.round}:${textKey(run.question)}`;
        await this.reportToChat(projectId, request.chatId, revisionAskReport(run.prNumber, run.question), id, where);
      }
    }
  }

  /**
   * Phil's line in a chat from outside a turn (a background run reporting back): added to the chat's
   * conversation and sent to the chat's open pages as a `reply` naming the chat. Nothing when the chat is
   * gone or none was named, or when the report (`id`) is there already. Best effort: it never throws, so a
   * chat that can't be written to never holds up a run's ending or the build slot; a failure is logged for
   * Phil's developers (`where` names the run).
   */
  private async reportToChat(projectId: string, chatId: string, text: string, id: string, where: { runId?: string; itemId: string }): Promise<void> {
    if (!chatId) return;
    try {
      const project = await getProject(this.db, projectId);
      if (!project) return;
      if (!(await appendAssistantTurn({ env: this.env, db: this.db, project }, chatId, text, id))) return;
    } catch (err) {
      console.error("revision.chat_report_failed", { ...where, chatId, error: errorMessage(err) });
      return;
    }
    for (const ws of this.ctx.getWebSockets(projectId)) {
      if ((ws.deserializeAttachment() as SocketChat | null)?.chatId === chatId) send(ws, { type: "reply", chatId, text });
    }
  }

  /**
   * The project's PR `prNumber` merged or closed (recorded by prClosed, now or before): a revision of it can't
   * go on (builds.endRevisionOfPr). One that was still waiting is dropped, and the chat that asked told.
   */
  private async followPrClose(project: Project, prNumber: number, merged: boolean): Promise<void> {
    const runs = (await findRunsByPr(this.db, project.repo, prNumber)).filter((r) => r.projectId === project.id);
    const itemId = runs.at(-1)?.itemId;
    if (!itemId) return;
    const dropped = await builds.endRevisionOfPr(this.builds(), itemId, prNumber, merged);
    if (dropped) await this.reportToChat(project.id, dropped.chatId, revisionDroppedReport(prNumber, merged), `revision:${itemId}:${dropped.after}:dropped`, { itemId });
  }

  /**
   * The Ledger calls this when the factory budget frees up after refusing this project (and, since a
   * build that didn't fit leaves the project on its list, every alarm while nothing is reached). The
   * builds are pumped (runs the budget paused are resumed once a build fits, and the slot filled; a run
   * that can't be reached is retried by the pump's own retry), and items whose pass it refused woken.
   * Each step is safe to repeat and changes nothing visible when there is nothing to do. Throws if the
   * pump or the wake failed, so the Ledger keeps the project waiting and calls again.
   */
  budgetReleased(projectId: string): Promise<void> {
    return this.serial(async () => {
      await this.ctx.storage.put("projectId", projectId);
      let failure: { err: unknown } | null = null;
      try {
        await builds.pumpBuilds(this.builds(), projectId);
      } catch (err) {
        failure = { err };
      }
      await this.wakeBudgetWaiting(projectId);
      if (failure) throw failure.err;
    });
  }

  // Items whose pass the factory budget refused (runDue's `budgetWait:` keys) get a new pass: woken
  // like a comment wakes them, unless they moved on since (another pass ran them, or they were dropped)
  // or are parked. A paused project's items stay pending and run once it is resumed. The keys go last,
  // so a retry after a failure finds them again.
  private async wakeBudgetWaiting(projectId: string): Promise<void> {
    const keys = [...(await this.ctx.storage.list({ prefix: BUDGET_WAIT })).keys()];
    if (keys.length === 0) return;
    const db = this.db;
    const now = this.now();
    for (const key of keys) {
      const item = await getItem(db, key.slice(BUDGET_WAIT.length));
      if (!item || !ACTIVE_STATES.has(item.state) || item.pendingSince !== null || (await this.isParked(item.id))) continue;
      await setItem(db, item.id, { pendingSince: now });
    }
    await this.scheduleNext(projectId);
    // storage.delete takes at most 128 keys at a time.
    for (let i = 0; i < keys.length; i += STORAGE_BATCH) await this.ctx.storage.delete(keys.slice(i, i + STORAGE_BATCH));
  }

  /** Fills the build slot if it is free. */
  pumpBuilds(projectId: string): Promise<void> {
    return this.onBuilds(projectId, (d) => builds.pumpBuilds(d, projectId));
  }

  /** Start build: queues a ready item and fills the slot. */
  requestBuild(projectId: string, itemId: string): Promise<builds.BuildResult> {
    return this.onBuilds(projectId, (d) => builds.requestBuild(d, projectId, itemId));
  }

  /**
   * Retry: a new attempt of a failed, stopped or budget-paused build, or of a closed PR. An item stopped
   * before it ever built goes back through triage instead (from `checking`), with "Retrying." on its ticket.
   */
  retryBuild(projectId: string, itemId: string, note: string | null): Promise<builds.BuildResult> {
    return this.onBuilds(projectId, async (d) => {
      const item = await getItem(this.db, itemId);
      if (item?.projectId === projectId && item.state === "stopped" && !(await latestRun(this.db, item.id))) {
        await this.retryTriage(item, note);
        return { ok: true };
      }
      return builds.retryBuild(d, projectId, itemId, note);
    });
  }

  // A stopped item that never built starts again where it stopped: in triage. The ticket hears "Retrying."
  // (keyed per retry: such an item can be stopped and retried more than once). The note, as for any retry,
  // is its first build's first nudge.
  private async retryTriage(item: Item, note: string | null): Promise<void> {
    const project = await getProject(this.db, item.projectId);
    await enqueueTicketUpdates(this.db, item, [{ key: `item:${item.id}:retry:triage:${crypto.randomUUID()}:comment`, kind: "comment", body: "Retrying." }], this.now());
    await builds.rememberRetryNote(this.ctx.storage, item.id, note, 0);
    await appendEvent(this.db, item.id, "retry_requested", { note });
    const paused = project?.status === "paused";
    await this.unpark(item);
    await this.revive(item, "retry", paused);
    // While paused nothing is scheduled; resuming looks for this.
    if (paused) await appendEvent(this.db, item.id, "received_while_paused", { kind: "retry" });
    await this.deliverUpdates(item.projectId);
    await this.scheduleNext(item.projectId);
  }

  answerRun(projectId: string, itemId: string, text: string): Promise<builds.BuildResult> {
    return this.onBuilds(projectId, (d) => builds.answerRun(d, projectId, itemId, text));
  }

  nudgeRun(projectId: string, itemId: string, text: string): Promise<builds.BuildResult> {
    return this.onBuilds(projectId, (d) => builds.nudgeRun(d, projectId, itemId, text));
  }

  /**
   * Stop work, from the Stop dialog: the user's reason becomes the ticket's comment, and `statusId` (one of
   * the ticket's statuses, or null for none) is written to the ticket. A status not among them is a 409; if
   * they can't be read, a 502. See builds.stopWork for the rest.
   */
  stopWork(projectId: string, itemId: string, s: { reason: string; statusId: string | null; keepInQueue: boolean }): Promise<builds.BuildResult> {
    return this.onBuilds(projectId, async (d) => {
      const item = await getItem(this.db, itemId);
      // An item that can't be stopped is refused by builds.stopWork, without asking the ticket system.
      if (item?.projectId === projectId && WORKING_STATES.has(item.state) && s.statusId !== null) {
        const refused = await this.refuseStatus(projectId, s.statusId);
        if (refused) return refused;
      }
      return builds.stopWork(d, projectId, itemId, {
        stopId: crypto.randomUUID(),
        comment: s.reason,
        statusId: s.statusId,
        writeStatus: true,
        keepInQueue: s.keepInQueue,
        by: "user",
      });
    });
  }

  // Null if `statusId` is one of the team's statuses. The cached list is read again before a refusal, in case
  // the status was added within the hour.
  private async refuseStatus(projectId: string, statusId: string): Promise<builds.BuildResult | null> {
    const project = await getProject(this.db, projectId);
    if (!project) return { ok: false, status: 404, error: "No such project" };
    try {
      if ((await this.ticketStatuses(project)).some((st) => st.id === statusId)) return null;
      if ((await this.ticketStatuses(project, true)).some((st) => st.id === statusId)) return null;
    } catch (err) {
      console.error("ticket_sync.statuses_failed", { projectId, error: errorMessage(err) });
      return { ok: false, status: 502, error: STATUSES_UNREADABLE };
    }
    return { ok: false, status: 409, error: "That isn't one of this ticket's statuses" };
  }

  /**
   * The Stop dialog's status list: the ticket's statuses (Linear: its team's states; GitHub: open and
   * closed), and the one to offer first: the status the ticket had before Phil started building, else its
   * current one. `{ error }` if they can't be read. Read-only, so not on the serial chain (a triage pass
   * there can take minutes).
   */
  async ticketStatusOptions(projectId: string, itemId: string): Promise<{ statuses: TicketStatus[]; defaultStatusId: string | null } | { error: string }> {
    try {
      const project = await getProject(this.db, projectId);
      const item = await getItem(this.db, itemId);
      if (!project || !item || item.projectId !== projectId) return { error: "No such item" };
      const statuses = await this.ticketStatuses(project);
      const defaultStatusId = item.ticketStatusBefore ?? (await (await this.adapter(project)).getStatus(item.externalId)).id;
      return { statuses, defaultStatusId };
    } catch (err) {
      console.error("ticket_sync.statuses_failed", { projectId, itemId, error: errorMessage(err) });
      return { error: STATUSES_UNREADABLE };
    }
  }

  /**
   * The project's Ticket sync section: the team's statuses, the mapping in use (the saved one, or the
   * default for the ticket system) and whether it was saved. `{ error }` if the statuses can't be read.
   */
  async ticketSyncOptions(projectId: string): Promise<{ statuses: TicketStatus[]; settings: TicketSyncSettings; saved: boolean } | { error: string }> {
    try {
      const project = await getProject(this.db, projectId);
      if (!project) return { error: "No such project" };
      const statuses = await this.ticketStatuses(project);
      return { statuses, ...resolveTicketSync(project, statuses) };
    } catch (err) {
      console.error("ticket_sync.statuses_failed", { projectId, error: errorMessage(err) });
      return { error: TEAM_STATUSES_UNREADABLE };
    }
  }

  raiseRunBudget(projectId: string, itemId: string, usd: number): Promise<builds.BuildResult> {
    return this.onBuilds(projectId, (d) => builds.raiseRunBudget(d, projectId, itemId, usd));
  }

  /**
   * The poke after updates are added to the ticket queue: delivers what is due, then arms the alarm for
   * the next one (and whatever else the alarm has to do).
   */
  deliverTicketUpdates(projectId: string): Promise<void> {
    return this.serial(async () => {
      await this.ctx.storage.put("projectId", projectId);
      await this.deliverUpdates(projectId);
      await this.scheduleNext(projectId);
    });
  }

  /**
   * Retry sync, from the item's page: the item's failed ticket updates go back in the queue, due now, and
   * are delivered. On the serial chain, as the only deliverer (marking a failure reads, then writes). A 409
   * when nothing failed.
   */
  retrySync(projectId: string, itemId: string): Promise<builds.BuildResult> {
    return this.serial(async () => {
      const item = await getItem(this.db, itemId);
      if (!item || item.projectId !== projectId) return { ok: false, status: 404, error: "No such item" };
      if ((await retryFailedUpdates(this.db, itemId, this.now())) === 0) return { ok: false, status: 409, error: "Nothing to retry" };
      await this.ctx.storage.put("projectId", projectId);
      await this.deliverUpdates(projectId);
      await this.scheduleNext(projectId);
      return { ok: true };
    });
  }

  /**
   * A PR of the project merged or closed (the GitHub webhook, routed by repo and PR number). A redelivery is
   * dropped; the delivery is recorded per project, since a repo's PR event goes to every project building
   * into that repo. What prClosed queued is delivered at once.
   */
  handlePrEvent(projectId: string, e: PrEvent): Promise<void> {
    return this.serial(async () => {
      const project = await getProject(this.db, projectId);
      if (!project) return;
      await this.ctx.storage.put("projectId", projectId);
      if (!(await recordDelivery(this.db, "github", `${e.deliveryId}:${projectId}`))) return;
      const result = await prClosed(this.db, project, { number: e.prNumber, url: e.prUrl, merged: e.merged }, this.now());
      if (result !== "unknown") await this.followPrClose(project, e.prNumber, e.merged);
      if (result === "recorded") await this.deliverUpdates(projectId);
      await this.scheduleNext(projectId);
    });
  }

  // The safety check, when it is due: GitHub is asked for each PR not yet recorded merged or closed, and the
  // next check set PR_CHECK_MS on. Never throws; whatever failed is asked again at the next check.
  private async checkPrsIfDue(projectId: string): Promise<void> {
    const at = await this.ctx.storage.get<number>(PR_CHECK_AT);
    const now = this.now();
    if (at === undefined || at > now) return;
    await this.ctx.storage.put(PR_CHECK_AT, now + PR_CHECK_MS);
    try {
      const project = await getProject(this.db, projectId);
      if (!project) return;
      if (!project.repo) {
        console.warn("ticket_sync.pr_check_skipped", { projectId, reason: "the project has no GitHub repo" });
        return;
      }
      const storage = this.ctx.storage;
      await checkOpenPrs(
        this.db,
        project,
        this.hooks.github ?? githubPrClient(this.env),
        now,
        {
          list: async () => [...(await storage.list<ClosedCheck>({ prefix: CLOSED_CHECK })).values()],
          stop: (item, check) => this.endWork(project, item, check.deliveryId, "closed"),
          settled: (check) => storage.delete(`${CLOSED_CHECK}${check.itemId}`).then(() => undefined),
        },
        (prNumber, merged) => this.followPrClose(project, prNumber, merged),
      );
    } catch (err) {
      console.error("ticket_sync.pr_check_failed", { projectId, error: errorMessage(err) });
    }
  }

  // When the PR safety check runs next: kept while the project has a PR not yet recorded merged or closed,
  // or a closed ticket's check to settle (set PR_CHECK_MS from now if it wasn't), cleared once none is left.
  private async prCheckAt(projectId: string): Promise<number | null> {
    const storage = this.ctx.storage;
    const at = await storage.get<number>(PR_CHECK_AT);
    const closedChecks = (await storage.list({ prefix: CLOSED_CHECK, limit: 1 })).size;
    if ((await openPrRuns(this.db, projectId)).length === 0 && closedChecks === 0) {
      if (at !== undefined) await storage.delete(PR_CHECK_AT);
      return null;
    }
    if (at !== undefined) return at;
    const next = this.now() + PR_CHECK_MS;
    await storage.put(PR_CHECK_AT, next);
    return next;
  }

  /**
   * The poke after a chat upload is stored: arms the alarm so the sweep finds the file once it has gone
   * unsent for a day, even in a project with nothing else to wake it. An earlier alarm is kept.
   */
  armAttachmentSweep(projectId: string): Promise<void> {
    return this.serial(async () => {
      await this.ctx.storage.put("projectId", projectId);
      await this.scheduleNext(projectId);
    });
  }

  // When the project's oldest unsent upload is due for the sweep; one already overdue (its delete failed)
  // a little later, so a failing store can't spin the alarm.
  private async nextAttachmentSweepAt(projectId: string): Promise<number | null> {
    const row = await this.db.first<{ oldest: number | null }>(
      "SELECT MIN(created_at) AS oldest FROM chat_attachments WHERE project_id = ? AND sent_at IS NULL",
      [projectId],
    );
    if (row?.oldest == null) return null;
    const at = row.oldest + SWEEP_ALARM_DELAY_MS;
    const now = this.now();
    return at > now ? at : now + PUMP_RETRY_MS;
  }

  // Deletes chat uploads nobody sent within a day, paused or not (it spends nothing on the model). Never
  // throws: an upload that couldn't be deleted is found again by the next alarm.
  private async sweepAttachments(projectId: string): Promise<void> {
    try {
      await sweepUnsentAttachments(this.env, this.db, projectId, this.now());
    } catch (err) {
      console.error("attachments.sweep_failed", { projectId, error: errorMessage(err) });
    }
  }

  // Delivers the project's due ticket updates, paused or not (sync spends nothing on the model). Never
  // throws: whatever didn't go stays in the queue for the next alarm.
  private async deliverUpdates(projectId: string): Promise<void> {
    try {
      const project = await getProject(this.db, projectId);
      if (!project) return;
      await deliverDue({
        db: this.db,
        project,
        adapter: () => this.adapter(project),
        statuses: () => this.ticketStatuses(project),
        now: () => this.now(),
        notify: this.hooks.notify ?? ((e) => notify(notifierFor(this.env), e)),
      });
    } catch (err) {
      console.error("ticket_sync.deliver_failed", { projectId, error: errorMessage(err) });
    }
  }

  // The team's statuses, read at most once an hour unless `fresh`.
  private async ticketStatuses(project: Project, fresh = false): Promise<TicketStatus[]> {
    const now = this.now();
    if (!fresh) {
      const cached = await this.ctx.storage.get<CachedStatuses>(TICKET_STATUSES);
      if (cached && now >= cached.at && now - cached.at < TICKET_STATUSES_TTL_MS) return cached.statuses;
    }
    const statuses = await (await this.adapter(project)).listStatuses();
    await this.ctx.storage.put(TICKET_STATUSES, { at: now, statuses } satisfies CachedStatuses);
    return statuses;
  }

  // A build call on the serial chain. The project is recorded first: the alarm that retries a failed
  // pump finds it through storage.
  private onBuilds<T>(projectId: string, fn: (d: builds.BuildDeps) => Promise<T>): Promise<T> {
    return this.serial(async () => {
      await this.ctx.storage.put("projectId", projectId);
      return fn(this.builds());
    });
  }

  /** Runs every item whose wait has passed, then arms the alarm for the next one. */
  override alarm(): Promise<void> {
    return this.serial(() => this.onAlarm());
  }

  /**
   * Opens a chat socket: a WebSocket upgrade with `?projectId=`. The Worker's route checks the
   * Access token before forwarding here.
   * The socket is tagged with the project, so it survives hibernation.
   */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const projectId = new URL(request.url).searchParams.get("projectId");
    if (!projectId || !(await getProject(this.db, projectId))) return new Response("Unknown project", { status: 404 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [projectId]);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** One chat message from the page. Turns run through the serial chain, like every other entry point. */
  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    let message: ChatClientMessage;
    try {
      const parsed: unknown = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
      // An over-long text gets its own error: the page can tell the user to attach it as a file.
      const probe = parsed as { type?: unknown; text?: unknown } | null;
      if (probe?.type === "user" && typeof probe.text === "string" && probe.text.length > MAX_CHAT_TEXT) {
        send(ws, { type: "error", message: "That message is too long to send as text; attach it as a file instead." });
        return;
      }
      message = ChatClientMessage.parse(parsed);
    } catch {
      send(ws, { type: "error", message: "I didn't understand that message." });
      return;
    }
    const [projectId] = this.ctx.getTags(ws);
    // The socket remembers the chat it last spoke for (a page holds one chat per socket), so a background
    // report reaches the pages open on its chat; it survives hibernation.
    ws.serializeAttachment({ chatId: message.chatId } satisfies SocketChat);
    await this.serial(() => this.onChatMessage(ws, projectId, message));
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private get db(): SqlDb {
    return this.hooks.db ?? d1Sql(this.env.DB);
  }

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  private judge(): typeof judgeModule {
    return { ...judgeModule, ...this.hooks.judge };
  }

  private adapter(project: Project): Promise<TicketAdapter> {
    return this.hooks.adapter ? Promise.resolve(this.hooks.adapter(project)) : adapterFor(this.env, project);
  }

  private builds(): builds.BuildDeps {
    return {
      db: this.db,
      now: () => this.now(),
      runAgent: this.hooks.runAgent ?? ((runId) => this.env.RUN_AGENT.getByName(runId)),
      github: () => this.hooks.github ?? githubPrClient(this.env),
      storage: this.ctx.storage,
      ledger: this.hooks.ledger ?? ledgerFor(this.env),
      retryLater: () => this.retryPumpLater(),
      settled: () => this.pumpSettled(),
      deliverTicketUpdates: async (projectId) => {
        await this.deliverUpdates(projectId);
        await this.scheduleNext(projectId);
      },
      revisionEnded: (projectId, ended) => this.onRevisionEnded(this.builds(), projectId, ended),
      // Keyed by the attempt the request followed, as a drop is, so the stop is told once.
      waitingRevisionStopped: (projectId, itemId, request) =>
        this.reportToChat(projectId, request.chatId, revisionStoppedReport(request.prNumber), `revision:${itemId}:${request.after}:stopped`, { itemId }),
    };
  }

  // Something in a pump failed (a start, a stop, a note): pump again from the alarm, PUMP_RETRY_MS
  // later, doubling each time in a row up to PUMP_RETRY_MAX_MS. A retry already due later is kept.
  private async retryPumpLater(): Promise<void> {
    const storage = this.ctx.storage;
    const now = this.now();
    const at = await storage.get<number>("pumpRetryAt");
    if (at !== undefined && at > now) return;
    const retries = (await storage.get<number>("pumpRetries")) ?? 0;
    await storage.put("pumpRetries", retries + 1);
    await storage.put("pumpRetryAt", now + Math.min(PUMP_RETRY_MS * 2 ** retries, PUMP_RETRY_MAX_MS));
    await this.armAlarm();
  }

  private async pumpSettled(): Promise<void> {
    const storage = this.ctx.storage;
    if ((await storage.get<number>("pumpRetryAt")) === undefined && (await storage.get<number>("pumpRetries")) === undefined) return;
    await storage.delete(["pumpRetryAt", "pumpRetries"]);
    await this.armAlarm();
  }

  private async armAlarm(): Promise<void> {
    const projectId = await this.ctx.storage.get<string>("projectId");
    if (projectId) await this.scheduleNext(projectId);
  }

  // Linear knows the app user; GitHub comment authors are numeric user IDs and only the bot slug is
  // configured, so there Phil's own comments are left out by their recorded comment IDs instead.
  private philAuthorIds(project: Project): Set<string> {
    return project.sourceKind === "linear" ? new Set([this.env.LINEAR_APP_USER_ID]) : new Set();
  }

  // ---------- events ----------

  private async onEvent(projectId: string, event: TicketEvent): Promise<void> {
    const db = this.db;
    const project = await getProject(db, projectId);
    if (!project || project.sourceKind !== event.source.kind) {
      await appendEvent(db, null, "unrouted", { projectId, kind: event.kind, source: event.source });
      return;
    }
    await this.ctx.storage.put("projectId", projectId);
    if (!(await recordDelivery(db, event.source.kind, event.deliveryId))) return;

    // Loop guard, before the kind: Phil's own comment can contain `@phil` and parse as a mention.
    if (event.actor.isPhil) return;
    let item = await getItemByExternal(db, projectId, project.sourceKind, event.ticket.externalId);
    if (event.commentId && (await this.isPhilComment(item, event.commentId))) return;
    // Bots don't wake items and don't get replies (two bots could otherwise talk forever).
    const fromText = event.kind === "commented" || event.kind === "edited" || event.kind === "mention";
    if (fromText && event.actor.isBot) return;
    // Untrusted people (anyone, on a public GitHub repo, incl. an issue's own author) can't make Phil
    // work or spend: no wake, revive, new item or reply. Closing, deleting and unlabelling still drop the
    // item, since that can only reduce spend. Nor do they stop work by moving the ticket: on Linear that is
    // an app or integration (Linear's GitHub integration moves tickets on PR events).
    if (!event.actor.trusted) {
      if (event.kind === "mention") {
        await appendEvent(db, item?.id ?? null, "untrusted_mention", { actorId: event.actor.id });
        return;
      }
      if (event.kind === "commented") return;
      if (event.kind === "edited" || event.kind === "labeled" || event.kind === "reopened" || event.kind === "moved") {
        await appendEvent(db, item?.id ?? null, "untrusted_event", { kind: event.kind, actorId: event.actor.id });
        return;
      }
    }

    const paused = project.status === "paused";
    switch (event.kind) {
      case "labeled":
        item = await this.onLabeled(project, item, event, paused);
        break;
      case "unlabeled":
        await this.onUnlabeled(project, item, event);
        break;
      case "closed":
        await this.onClosed(project, item, event);
        break;
      case "deleted":
        await this.onDeleted(project, item, event);
        break;
      case "moved":
        await this.onMoved(project, item, event);
        break;
      case "reopened":
        await this.onReopened(project, item, paused);
        break;
      case "commented":
      case "edited":
        if (item && ACTIVE_STATES.has(item.state)) await this.wake(item, paused);
        else if (item?.state === "building") {
          const news = await this.ticketNews(project, item, event);
          if (news !== null) await builds.nudgeFromTicket(this.builds(), item, news);
        }
        break;
      case "mention":
        // While paused a mention is only logged: no model call, no reply.
        if (!paused) await this.onMention(project, item, event);
        break;
    }
    if (paused) await appendEvent(db, item?.id ?? null, "received_while_paused", { kind: event.kind, deliveryId: event.deliveryId });
  }

  // A comment Phil posted: on a tracked item, by its recorded IDs; on an untracked ticket (a reply to a
  // mention), by the item-less `comment_posted` events.
  private async isPhilComment(item: Item | null, commentId: string): Promise<boolean> {
    if (item) return (await philCommentIds(this.db, item.id)).has(commentId);
    const row = await this.db.first<{ id: string }>(
      "SELECT id FROM item_events WHERE item_id IS NULL AND kind = 'comment_posted' AND json_extract(detail_json, '$.commentId') = ?",
      [commentId],
    );
    return row !== null;
  }

  private async onLabeled(project: Project, item: Item | null, event: TicketEvent, paused: boolean): Promise<Item | null> {
    if (event.label?.toLowerCase() !== PHIL_LABEL) return item;
    if (!item) return this.enter(project, event, "label", paused);
    if (item.state === "dropped") await this.revive(item, "relabeled", paused);
    return item;
  }

  private async onUnlabeled(project: Project, item: Item | null, event: TicketEvent): Promise<void> {
    if (event.label?.toLowerCase() !== PHIL_LABEL || !item || item.state === "dropped" || item.state === "merged") return;
    // Linear's update payload has label IDs only, so "phil was removed" is inferred. Check the ticket.
    if (project.sourceKind === "linear") {
      let labels: string[];
      try {
        labels = (await (await this.adapter(project)).getTicket(item.externalId)).labels;
      } catch (err) {
        await appendEvent(this.db, item.id, "label_check_failed", { error: errorMessage(err) });
        return;
      }
      if (hasPhilLabel(labels)) return;
    }
    if (WORKING_STATES.has(item.state)) await this.endWork(project, item, event.deliveryId, "unlabeled");
    else await this.drop(item, "unlabeled");
  }

  // Closed (Done, Canceled, or a GitHub close). An item Phil is working on is stopped and dropped, and the
  // ticket told; any other item is dropped as before. A pr_open item's PR is looked at first, unless the
  // ticket was cancelled (GitHub's close has no status and counts as completed): merged, it is the merge
  // (prClosed), not a stop. GitHub unreachable: the item stays pr_open and the next safety check decides.
  // A merged item is left as it is: its work is done (Linear's GitHub integration closes the ticket after the
  // merge), so the close changes nothing, and closing, unlabelling or deleting it never drops it.
  private async onClosed(project: Project, item: Item | null, event: TicketEvent): Promise<void> {
    if (!item || item.state === "dropped" || item.state === "merged") return;
    if (!WORKING_STATES.has(item.state)) {
      await this.drop(item, "closed");
      return;
    }
    if (item.state === "pr_open" && event.status?.type !== "canceled") {
      const github = this.hooks.github ?? githubPrClient(this.env);
      let outcome: "merged" | "stop";
      try {
        outcome = await closedTicketPr(this.db, project, item, github, this.now());
      } catch (err) {
        await appendEvent(this.db, item.id, "pr_check_failed", { prNumber: (await latestRun(this.db, item.id))?.prNumber ?? null, error: errorMessage(err) });
        await this.ctx.storage.put(`${CLOSED_CHECK}${item.id}`, { itemId: item.id, deliveryId: event.deliveryId } satisfies ClosedCheck);
        await this.scheduleNext(project.id);
        return;
      }
      if (outcome === "merged") {
        const prNumber = (await latestRun(this.db, item.id))?.prNumber;
        if (prNumber != null) await this.followPrClose(project, prNumber, true);
        await this.deliverUpdates(project.id);
        await this.scheduleNext(project.id);
        return;
      }
    }
    await this.endWork(project, item, event.deliveryId, "closed");
  }

  // Deleted (Linear): as for a cancel, but nothing can be said on the ticket, and what was still waiting to
  // go to it is set aside (superseded, so no failure and no email).
  private async onDeleted(project: Project, item: Item | null, event: TicketEvent): Promise<void> {
    if (!item) return;
    await supersedePending(this.db, project.id, item.externalId);
    if (item.state === "dropped" || item.state === "merged") return;
    if (WORKING_STATES.has(item.state)) await this.endWork(project, item, event.deliveryId, "deleted");
    else await this.drop(item, "deleted");
  }

  // Moved to another open status (Linear; trusted people only, see onEvent) while building or pr_open:
  // Stop work keeping that status, unless the move is Phil's own (the status it last wrote, or the step's
  // mapped status), a bot's, a pr_open ticket moving between started states (an integration following the
  // PR), or Phil can't read the team's statuses to tell. Those are recorded as `ticket_move_ignored`. Moves
  // of items in other states are left alone.
  private async onMoved(project: Project, item: Item | null, event: TicketEvent): Promise<void> {
    if (!item) return;
    // Open again: a close GitHub couldn't settle no longer stands.
    await this.forgetClosedCheck(item);
    if (item.state !== "building" && item.state !== "pr_open") return;
    const status = event.status;
    const ignore = async (reason: string): Promise<void> => {
      await appendEvent(this.db, item.id, "ticket_move_ignored", { statusId: status?.id ?? null, reason });
    };
    if (!status) return ignore("no_status");
    if (status.id === item.lastWrittenStatus) return ignore("last_written");
    if (event.actor.isBot) return ignore("bot");
    if (item.state === "pr_open" && status.type === "started") return ignore("pr_open_started");
    let mapped: string | null;
    try {
      const { settings } = resolveTicketSync(project, await this.ticketStatuses(project));
      mapped = item.state === "building" ? settings.building : settings.prOpened;
    } catch (err) {
      console.error("ticket_sync.statuses_failed", { projectId: project.id, itemId: item.id, error: errorMessage(err) });
      return ignore("statuses_unreadable");
    }
    if (status.id === mapped) return ignore("mapped");
    await builds.stopWork(this.builds(), project.id, item.id, {
      stopId: event.deliveryId,
      comment: `Stopped because the ticket was moved to ${status.name}. Retry in the factory to restart.`,
      statusId: status.id,
      writeStatus: false,
      keepInQueue: true,
      by: "ticket",
    });
  }

  // The ticket ended Phil's work on an item in WORKING_STATES: its run ends, the item is dropped, and the
  // ticket loses Phil's step labels and hears why (a deleted ticket hears nothing). Keyed by the delivery.
  private async endWork(project: Project, item: Item, deliveryId: string, reason: "closed" | "deleted" | "unlabeled"): Promise<void> {
    const comment = reason === "deleted" ? null : ENDED_COMMENTS[reason];
    const result = await builds.stopWork(this.builds(), project.id, item.id, {
      stopId: deliveryId,
      comment: comment ?? "",
      statusId: null,
      writeStatus: false,
      keepInQueue: false,
      by: "ticket",
      ended: { reason, updates: comment === null ? [] : ticketEndedUpdates(item.id, deliveryId, comment) },
    });
    if (!result.ok) console.error("build.ticket_stop_refused", { itemId: item.id, reason, error: result.error });
  }

  // The ticket is open again (reopened, or moved by a trusted person): a close of a pr_open item that GitHub
  // couldn't settle (CLOSED_CHECK) no longer stands, so the next safety check mustn't stop and drop it.
  private async forgetClosedCheck(item: Item): Promise<void> {
    await this.ctx.storage.delete(`${CLOSED_CHECK}${item.id}`);
  }

  // What a building item's run hears of a ticket comment (its text, cut short; nothing for an empty
  // one) or edit (the ticket's new title and the start of its description, read again since the event
  // carries neither).
  private async ticketNews(project: Project, item: Item, event: TicketEvent): Promise<string | null> {
    if (event.kind === "commented") return builds.ticketCommentNudge(event.commentBody);
    try {
      const ticket = await (await this.adapter(project)).getTicket(item.externalId);
      return builds.ticketEditNudge(ticket.title, ticket.body);
    } catch (err) {
      console.error("build.ticket_read_failed", { itemId: item.id, error: errorMessage(err) });
      return "Ticket edited (Phil couldn't read its new text).";
    }
  }

  private async onReopened(project: Project, item: Item | null, paused: boolean): Promise<void> {
    if (!item) return;
    await this.forgetClosedCheck(item);
    if (item.state !== "dropped") return;
    let labels: string[];
    try {
      labels = (await (await this.adapter(project)).getTicket(item.externalId)).labels;
    } catch (err) {
      await appendEvent(this.db, item.id, "label_check_failed", { error: errorMessage(err) });
      return;
    }
    if (hasPhilLabel(labels)) await this.revive(item, "reopened", paused);
  }

  /**
   * Mentions (trusted actors only). A dropped item counts as pick_up, with no model call: it revives if
   * the ticket is open and labelled phil, gets its status if open without the label, and nothing if
   * closed. Otherwise the comment is classified:
   * - status: reply with the item's status (or "not tracking" on an untracked ticket)
   * - other: reply with what Phil can do
   * - pick_up: a ready or building item gets its status (no second "Queued")
   * - recheck: a ready item goes back to `checking` and gets a new pass (the ticket may have changed);
   *   on a building item the comment is a nudge for its run, from the ticket
   * - pick_up / recheck on a build that ended (pr_open, failed, stopped): a reply saying to use Retry
   *   on the item page; nothing is woken
   * - pick_up / recheck: a live item is un-parked and woken; an untracked ticket gets a new item
   * A status reply on an item that needs attention (parked, or its last pass check_failed) says to
   * try `@phil recheck`.
   */
  private async onMention(project: Project, item: Item | null, event: TicketEvent, retry?: MentionRetry): Promise<void> {
    if (item?.state === "dropped") {
      let ticket: Awaited<ReturnType<TicketAdapter["getTicket"]>>;
      try {
        ticket = await (await this.adapter(project)).getTicket(item.externalId);
      } catch (err) {
        await appendEvent(this.db, item.id, "label_check_failed", { error: errorMessage(err) });
        return;
      }
      if (ticket.state !== "open") return;
      if (!hasPhilLabel(ticket.labels)) return this.reply(project, item, item.externalId, statusComment(item));
      await this.unpark(item);
      await this.revive(item, "mention", false);
      return;
    }
    const db = this.db;
    let intent: judgeModule.MentionIntent["intent"];
    try {
      ({ intent } = await this.judge().classifyMention(
        {
          env: this.env,
          db,
          project,
          tag: item ? { item: item.id } : {},
          phil: { authorIds: this.philAuthorIds(project), commentIds: item ? await philCommentIds(db, item.id) : new Set() },
          ledger: this.hooks.ledger,
        },
        event.commentBody ?? "",
      ));
    } catch (err) {
      // The Ledger couldn't be reached (classify_mention is never refused, only this): the mention is
      // kept and classified again later, not lost.
      if (err instanceof FactoryBudgetUnavailableError) return this.deferMention(project, item, event, retry);
      await appendEvent(db, item?.id ?? null, "mention_failed", { ticket: event.ticket.externalId, error: errorMessage(err) });
      return;
    }
    await appendEvent(db, item?.id ?? null, "mention", { ticket: event.ticket.externalId, intent });

    if (intent === "other") return this.reply(project, item, event.ticket.externalId, otherComment());
    if (!item) {
      if (intent === "status") return this.reply(project, null, event.ticket.externalId, untrackedComment());
      await this.enter(project, event, "mention", false);
      return;
    }
    const queuedOrBuilding = item.state === "ready" || item.state === "building";
    if (intent === "status" || (queuedOrBuilding && intent === "pick_up")) {
      return this.reply(project, item, item.externalId, statusComment(item, await itemAttention(db, item)));
    }
    // A recheck during a build: the comment reaches the run like an edit would. Readiness isn't rerun.
    if (item.state === "building") {
      const news = builds.ticketCommentNudge(event.commentBody);
      if (news !== null) await builds.nudgeFromTicket(this.builds(), item, news);
      return;
    }
    // A build that ended isn't started over from the ticket: Retry, on the item page, does that.
    if (BUILD_ENDED.has(item.state)) return this.reply(project, item, item.externalId, retryComment(item));
    if (item.state === "ready") {
      await setItem(db, item.id, { state: "checking" });
      await appendEvent(db, item.id, "recheck_requested", { from: "ready" });
    }
    await this.unpark(item);
    await this.wake(item, false);
  }

  // Keeps a mention to classify again (storage `mentionRetry:<deliveryId>`), after RETRY_DELAYS_MS[n - 1]
  // for its nth try in a row (the last delay repeats). One still failing MENTION_GIVE_UP_MS after it
  // arrived is given up as mention_failed.
  private async deferMention(project: Project, item: Item | null, event: TicketEvent, prior: MentionRetry | undefined): Promise<void> {
    const now = this.now();
    const key = MENTION_RETRY + event.deliveryId;
    const firstAt = prior?.firstAt ?? now;
    if (now - firstAt >= MENTION_GIVE_UP_MS) {
      await this.ctx.storage.delete(key);
      await appendEvent(this.db, item?.id ?? null, "mention_failed", { ticket: event.ticket.externalId, error: BUDGET_UNAVAILABLE_TEXT });
      return;
    }
    const tries = (prior?.tries ?? 0) + 1;
    const at = now + RETRY_DELAYS_MS[Math.min(tries, RETRY_DELAYS_MS.length) - 1];
    // For Phil's developers.
    console.error("mention.deferred", { ticket: event.ticket.externalId, tries });
    await this.ctx.storage.put(key, { event, firstAt, tries, at } satisfies MentionRetry);
    await this.scheduleNext(project.id);
  }

  // Mentions kept by deferMention whose time has come: classified again, on the item as it is now.
  private async retryMentions(project: Project): Promise<void> {
    const now = this.now();
    for (const [key, retry] of await this.ctx.storage.list<MentionRetry>({ prefix: MENTION_RETRY })) {
      if (retry.at > now) continue;
      // Taken off first: a failed classification puts it back (deferMention).
      await this.ctx.storage.delete(key);
      try {
        const item = await getItemByExternal(this.db, project.id, project.sourceKind, retry.event.ticket.externalId);
        await this.onMention(project, item, retry.event, retry);
      } catch (err) {
        // The database, most likely: kept for another try.
        console.error("mention.retry_failed", { ticket: retry.event.ticket.externalId, error: errorMessage(err) });
        await this.ctx.storage.put(key, { ...retry, at: now + RETRY_DELAYS_MS[0] } satisfies MentionRetry);
      }
    }
  }

  private async reply(project: Project, item: Item | null, externalId: string, body: string): Promise<void> {
    const db = this.db;
    try {
      const { id } = await (await this.adapter(project)).postComment(externalId, body);
      // Item-less replies keep the ticket, so the loop guard and the history can find them.
      await appendEvent(db, item?.id ?? null, "comment_posted", item ? { commentId: id } : { commentId: id, ticket: externalId });
    } catch (err) {
      await appendEvent(db, item?.id ?? null, "post_failed", { purpose: "mention_reply", ticket: externalId, error: errorMessage(err) });
    }
  }

  // ---------- chat ----------

  private async onChatMessage(ws: WebSocket, projectId: string, message: ChatClientMessage): Promise<void> {
    const db = this.db;
    try {
      const project = await getProject(db, projectId);
      if (!project) {
        send(ws, { type: "error", message: "This project no longer exists." });
        return;
      }
      // The alarm finds the project through storage; a chat may be the project's first activity.
      await this.ctx.storage.put("projectId", projectId);
      if (message.type === "history") {
        // Rebuilding history runs no node, so it needs no ticket adapter.
        send(ws, { type: "history", ...(await chatHistory({ env: this.env, db, project }, message.chatId)) });
        return;
      }
      const adapter = await this.adapter(project);
      const paused = project.status === "paused";
      const deps: ChatDeps = {
        env: this.env,
        db,
        project,
        adapter,
        model: this.hooks.model,
        judge: this.hooks.judge,
        ledger: this.hooks.ledger,
        handOff: (item, created, goal) => this.handOffFromChat(item, created, goal, paused),
        pickUp: (ticket) => this.pickUpFromChat(project, adapter, ticket, paused),
        // Already on the serial chain (a chat turn): the build call runs here, not through onBuilds.
        revise: async (item, ask) => {
          const result = await builds.queueRevision(this.builds(), project.id, item.id, ask);
          return result.ok ? null : result.error;
        },
      };
      // The files are claimed before the turn: one that isn't this project's (or is another chat's) stops
      // the message, and no turn runs.
      let attachments: AttachmentRef[] | undefined;
      if (message.type === "user" && message.attachments?.length) {
        const claimed = await claimAttachments(db, projectId, message.chatId, message.attachments, this.now());
        if (claimed.refused.length > 0) {
          send(ws, { type: "error", message: "I couldn't find one of those attachments; attach it again." });
          return;
        }
        attachments = claimed.ok;
      }
      const input: ChatInput =
        message.type === "user"
          ? { text: message.text, ...(attachments ? { attachments } : {}) }
          : message.type === "confirm"
            ? { confirm: message.choice }
            : { changes: message.action, ids: message.ids };
      const out = await runChatTurn(
        deps,
        message.chatId,
        input,
        (text) => send(ws, { type: "token", text }),
        (text) => send(ws, { type: "status", text }),
      );
      if (out.reply !== undefined) send(ws, { type: "reply", text: out.reply });
      if (out.changes) send(ws, { type: "changes", ...out.changes });
      if (out.confirm) send(ws, { type: "confirm", ...out.confirm });
      if (out.filed) send(ws, { type: "filed", item: out.filed });
      if (out.error) send(ws, { type: "error", message: out.error });
    } catch (err) {
      // The database, the adapter's setup, or a bug. Recorded for Phil's developers; the page sees a short error.
      await appendEvent(db, null, "chat_failed", { chatId: message.chatId, step: message.type, error: errorMessage(err) }).catch(() => undefined);
      send(ws, { type: "error", message: "Something went wrong on Phil's side. Try again in a moment." });
    }
  }

  // A filed chat's item enters triage like any other: a new item through start(), a known one through
  // revive() (un-parked first, since the chat is an explicit request). While paused nothing is scheduled,
  // and `received_while_paused` is what unpausing looks for. An item already past triage isn't sent
  // back: a building item's run gets the agreed goal as the user's nudge, and an ended build waits for
  // Retry. What the chat should say about it comes back (null: nothing to add).
  private async handOffFromChat(item: Item, created: boolean, goal: { title: string; body: string }, paused: boolean): Promise<string | null> {
    if (!created && item.state === "building") {
      // Already on the serial chain (a chat turn): the build call runs here, not through onBuilds.
      const result = await builds.nudgeRun(this.builds(), item.projectId, item.id, `Agreed in chat: ${goal.title}\n\n${goal.body}`);
      return result.ok
        ? "This is being built now, so I passed what we agreed to the build. The coding agent gets it at its next round."
        : "This is being built now, but I couldn't pass what we agreed to the build. Send it as a nudge on the item's page.";
    }
    if (!created && BUILD_ENDED.has(item.state)) return retryComment(item);
    if (created) {
      await this.start(item, "chat", paused);
    } else {
      await this.unpark(item);
      await this.revive(item, "chat", paused);
    }
    if (paused) await appendEvent(this.db, item.id, "received_while_paused", { kind: "chat" });
    return null;
  }

  // The chat's pick_up: an existing ticket is queued as the phil label would queue it. The label goes
  // on the ticket too, so the ticket shows Phil has it; the webhook that comes back is Phil's own and
  // the loop guard drops it. A dropped item comes back; an item already in triage (or ready) is left
  // alone. This runs inside a chat turn, already on the serial chain.
  // The label goes on before the item is made: a failed label then leaves no item behind at `triaging`
  // that a retried Apply would take for one already in triage.
  private async pickUpFromChat(
    project: Project,
    adapter: TicketAdapter,
    ticket: Ticket,
    paused: boolean,
  ): Promise<{ started: boolean; state: ItemState }> {
    // The ticket is read again at Apply, so one closed since it was proposed isn't queued; the row fails with this.
    if (ticket.state === "closed") throw new Error(closedRefusal(ticket));
    const existing = await getItemByExternal(this.db, project.id, project.sourceKind, ticket.externalId);
    if (existing && existing.state !== "dropped") return { started: false, state: existing.state };
    await adapter.addLabel(ticket.externalId, PHIL_LABEL);
    const { item, created } = await upsertItem(this.db, project.id, {
      kind: project.sourceKind,
      externalId: ticket.externalId,
      externalKey: ticket.externalKey,
      externalUrl: ticket.url,
      title: ticket.title,
    });
    if (created) {
      await this.start(item, "chat", paused);
    } else {
      // An explicit request, as a mention's pick_up is: a parked item runs again.
      await this.unpark(item);
      await this.revive(item, "chat", paused);
    }
    if (paused) await appendEvent(this.db, item.id, "received_while_paused", { kind: "chat" });
    return { started: true, state: "checking" };
  }

  // ---------- lifecycle ----------

  private async enter(project: Project, event: TicketEvent, via: "label" | "mention", paused: boolean): Promise<Item> {
    const { item } = await upsertItem(this.db, project.id, {
      kind: project.sourceKind,
      externalId: event.ticket.externalId,
      externalKey: event.ticket.externalKey,
      externalUrl: event.ticket.url,
      title: event.ticket.title,
    });
    return this.start(item, via, paused);
  }

  // New items start at `checking`, before any pass, so a failed first judgement can't put them back to `triaging`.
  private async start(item: Item, via: "label" | "mention" | "chat", paused: boolean): Promise<Item> {
    await setItem(this.db, item.id, { state: "checking" });
    await appendEvent(this.db, item.id, "entered", { via });
    const entered = { ...item, state: "checking" as const };
    await this.wake(entered, paused);
    return entered;
  }

  // Reopened while labelled, relabelled, mentioned, or filed again from chat: the same item starts again at `checking`.
  private async revive(item: Item, reason: "reopened" | "relabeled" | "mention" | "chat" | "retry", paused: boolean): Promise<void> {
    await setItem(this.db, item.id, { state: "checking" });
    await appendEvent(this.db, item.id, "revived", { reason });
    await this.wake(item, paused);
  }

  // A dropped item leaves the build queue too; revived, it queues again when it is next found ready. The
  // ticket's status from before Phil started is forgotten: a revived item's next build records it afresh.
  // Its forward status rows not yet delivered are set aside, as for a stop (builds.stopWork), and a revision
  // left waiting is forgotten.
  private async drop(item: Item, reason: "closed" | "deleted" | "unlabeled"): Promise<void> {
    await setItem(this.db, item.id, { state: "dropped", pendingSince: null, buildQueuedAt: null, ticketStatusBefore: null });
    await builds.forgetRevision(this.ctx.storage, item.id);
    await this.db.batch([supersedeForwardStatusesStatement(item.projectId, item.externalId)]);
    await appendEvent(this.db, item.id, "dropped", { reason });
  }

  // Coalescing: pending_since is the time of the LAST waking event. While paused nothing is scheduled;
  // the `received_while_paused` event is what unpausing looks for.
  // A parked item (see RETRY_DELAYS_MS) is not woken; only unpark() lets it run again.
  private async wake(item: Item, paused: boolean): Promise<void> {
    if (paused || (await this.isParked(item.id))) return;
    await setItem(this.db, item.id, { pendingSince: this.now() });
    await this.scheduleNext(item.projectId);
  }

  private async scheduleNext(projectId: string): Promise<void> {
    const row = await this.db.first<{ next: number | null }>(
      "SELECT MIN(pending_since) AS next FROM items WHERE project_id = ? AND pending_since IS NOT NULL",
      [projectId],
    );
    // A pump to retry (see retryPumpLater) shares the alarm with triage.
    const retryAt = await this.ctx.storage.get<number>("pumpRetryAt");
    let next: number | undefined;
    if (row?.next != null) {
      // An item still overdue here is one the alarm couldn't settle (its bookkeeping failed). Try again
      // after another wait rather than at once, so a broken database can't spin the alarm.
      const at = row.next + COALESCE_MS;
      const now = this.now();
      next = at > now ? at : now + COALESCE_MS;
    }
    if (retryAt !== undefined && (next === undefined || retryAt < next)) next = retryAt;
    // So do mentions kept to classify again (see deferMention).
    for (const retry of (await this.ctx.storage.list<MentionRetry>({ prefix: MENTION_RETRY })).values()) {
      if (next === undefined || retry.at < next) next = retry.at;
    }
    // And the ticket updates still to deliver.
    const due = await this.nextDeliveryAt(projectId);
    if (due !== null && (next === undefined || due < next)) next = due;
    // And the PR safety check.
    const prCheck = await this.prCheckAt(projectId);
    if (prCheck !== null && (next === undefined || prCheck < next)) next = prCheck;
    // And the sweep of uploads nobody sent.
    const sweep = await this.nextAttachmentSweepAt(projectId);
    if (sweep !== null && (next === undefined || sweep < next)) next = sweep;
    if (next === undefined) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  // When the project's next ticket update falls due; one already overdue (see DELIVERY_AGAIN_MS) a little later.
  private async nextDeliveryAt(projectId: string): Promise<number | null> {
    const due = await nextDueAt(this.db, projectId);
    if (due === null) return null;
    const now = this.now();
    return due > now ? due : now + DELIVERY_AGAIN_MS;
  }

  private async isParked(itemId: string): Promise<boolean> {
    const row = await this.db.first<{ kind: string }>(
      "SELECT kind FROM item_events WHERE item_id = ? AND kind IN ('triage_parked', 'unparked') ORDER BY at DESC, rowid DESC LIMIT 1",
      [itemId],
    );
    return row?.kind === "triage_parked";
  }

  // An explicit, trusted pick_up or recheck: run a parked item again, with the error count reset.
  private async unpark(item: Item): Promise<void> {
    if (await this.isParked(item.id)) await appendEvent(this.db, item.id, "unparked", {});
  }

  // Triage errors in a row, newest back to the last event that ends a run (ERROR_RUN_RESETS).
  private async consecutiveErrors(itemId: string): Promise<number> {
    const kinds = (await listEvents(this.db, itemId)).map((e) => e.kind);
    let count = 0;
    for (let i = kinds.length - 1; i >= 0 && !ERROR_RUN_RESETS.has(kinds[i]); i--) {
      if (kinds[i] === "triage_error") count++;
    }
    return count;
  }

  // ---------- pausing ----------

  private async onPaused(projectId: string, paused: boolean): Promise<void> {
    const db = this.db;
    await this.ctx.storage.put("projectId", projectId);
    await updateProject(db, projectId, { status: paused ? "paused" : "active" });
    if (paused) {
      // item_events.at is wall-clock time, so the pause start is too.
      await this.ctx.storage.put("pausedAt", Date.now());
      // A running build finishes its round, then holds until the project is resumed.
      await builds.holdBuilds(this.builds(), projectId);
      return;
    }
    const pausedAt = (await this.ctx.storage.get<number>("pausedAt")) ?? 0;
    await this.ctx.storage.delete("pausedAt");
    const rows = await db.all<{ id: string }>(
      `SELECT DISTINCT i.id FROM items i JOIN item_events e ON e.item_id = i.id
       WHERE i.project_id = ? AND e.kind = 'received_while_paused' AND e.at >= ?
         AND i.state IN ('triaging', 'checking', 'waiting')`,
      [projectId, pausedAt],
    );
    const now = this.now();
    for (const { id } of rows) {
      if (!(await this.isParked(id))) await setItem(db, id, { pendingSince: now });
    }
    await this.scheduleNext(projectId);
    // Held builds queue again, and the slot is filled.
    await builds.releaseBuilds(this.builds(), projectId);
  }

  // ---------- the alarm ----------

  private async onAlarm(): Promise<void> {
    const db = this.db;
    const projectId = await this.ctx.storage.get<string>("projectId");
    if (!projectId) return;
    // The PR safety check and the ticket updates first, paused or not (neither spends on the model): what the
    // check records is delivered in the same pass.
    await this.checkPrsIfDue(projectId);
    await this.deliverUpdates(projectId);
    await this.sweepAttachments(projectId);
    const retryAt = await this.ctx.storage.get<number>("pumpRetryAt");
    if (retryAt !== undefined && retryAt <= this.now()) {
      // A pump that failed earlier: try it again (it sets the next retry, with backoff, or clears it).
      await this.ctx.storage.delete("pumpRetryAt");
      try {
        await builds.pumpBuilds(this.builds(), projectId);
      } catch (err) {
        console.error("build.pump_retry_failed", { projectId, error: errorMessage(err) });
        await this.retryPumpLater();
      }
    }
    const project = await getProject(db, projectId);
    // Paused: pending items keep their pending_since; unpausing reschedules. A pump retry stays armed
    // (a paused project's pump still retries its stops), and so do the next ticket update and PR check.
    if (!project || project.status === "paused") {
      let at = await this.ctx.storage.get<number>("pumpRetryAt");
      const delivery = project ? await this.nextDeliveryAt(projectId) : null;
      if (delivery !== null && (at === undefined || delivery < at)) at = delivery;
      const prCheck = project ? await this.prCheckAt(projectId) : null;
      if (prCheck !== null && (at === undefined || prCheck < at)) at = prCheck;
      const sweep = project ? await this.nextAttachmentSweepAt(projectId) : null;
      if (sweep !== null && (at === undefined || sweep < at)) at = sweep;
      if (at !== undefined) await this.ctx.storage.setAlarm(at);
      return;
    }
    // While paused a mention gets no model call; one kept from before waits for the resume's scheduleNext.
    await this.retryMentions(project);

    const due = await db.all<{ id: string }>(
      "SELECT id FROM items WHERE project_id = ? AND pending_since IS NOT NULL AND pending_since <= ? ORDER BY pending_since",
      [projectId, this.now() - COALESCE_MS],
    );
    for (const { id } of due) {
      // Nothing about one item may stop the others. If even the bookkeeping fails, the item keeps its
      // pending_since and scheduleNext arms the alarm for another try.
      try {
        await this.runDue(project, id);
      } catch {
        // Already left pending; nothing else to record if the database itself is failing.
      }
    }
    await this.scheduleNext(projectId);
  }

  // One due item. pending_since is cleared only once the pass is settled (it ran, or its error is
  // recorded and the retry set); the serial chain means no event can arrive in between. An item the
  // pass found ready is queued to build, and the slot filled.
  private async runDue(project: Project, id: string): Promise<void> {
    const db = this.db;
    const item = await getItem(db, id);
    if (!item) return;
    // This pass replaces any earlier budget wait: a refusal below records it again.
    await this.ctx.storage.delete(`${BUDGET_WAIT}${id}`);
    if (!ACTIVE_STATES.has(item.state)) {
      await setItem(db, id, { pendingSince: null });
      return;
    }
    let state: ItemState;
    try {
      state = await runTriage({
        env: this.env,
        db,
        project,
        item,
        adapter: await this.adapter(project),
        judge: this.hooks.judge,
        philAuthorIds: this.philAuthorIds(project),
        ledger: this.hooks.ledger,
      });
    } catch (err) {
      // Refused by the factory budget: not an error, so no backoff and no park. The item waits, not
      // pending, until the Ledger releases the project (budgetReleased wakes the items listed under
      // budgetWait:). An unreachable Ledger is an ordinary error below. A pass refused again after a
      // release doesn't record the same budget_wait a second time in a row.
      if (err instanceof FactoryBudgetError) {
        await builds.recordBudgetWait(db, id, err.refusal);
        await this.ctx.storage.put(`${BUDGET_WAIT}${id}`, this.now());
        await setItem(db, id, { pendingSince: null });
        return;
      }
      // Network, rate limit, anything unexpected: record it and back off (RETRY_DELAYS_MS).
      await appendEvent(db, id, "triage_error", { error: errorMessage(err) });
      const errors = await this.consecutiveErrors(id);
      if (errors > RETRY_DELAYS_MS.length) {
        await appendEvent(db, id, "triage_parked", { errors });
        await setItem(db, id, { pendingSince: null });
        return;
      }
      // Due when now >= pending_since + COALESCE_MS, so this runs it RETRY_DELAYS_MS[errors - 1] from now.
      await setItem(db, id, { pendingSince: this.now() + RETRY_DELAYS_MS[errors - 1] - COALESCE_MS });
      return;
    }
    await setItem(db, id, { pendingSince: null });
    if (state === "ready") {
      try {
        const d = this.builds();
        await builds.queueBuild(d, item);
        await builds.pumpBuilds(d, project.id);
      } catch (err) {
        // For Phil's developers. The pass is settled; the item waits for the next pump, or Start build.
        console.error("build.queue_failed", { itemId: id, error: errorMessage(err) });
      }
    }
  }
}
