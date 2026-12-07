// The factory API, as the Worker serves it (see factory/worker/src/api.ts). Every call is a
// same-origin relative URL; the browser adds the Access cookie, Origin and Sec-Fetch-Site itself.

import type { IconName } from "./ui/ProjectIcon";

export type SourceKind = "github" | "linear";
export type Step = "converse" | "readiness" | "triage" | "classify_mention" | "match_ticket" | "plan" | "build" | "review" | "review_strong";
export const STEPS: Step[] = ["converse", "readiness", "triage", "classify_mention", "match_ticket", "plan", "build", "review", "review_strong"];

export type Registry = "npm" | "pypi" | "crates" | "go" | "rubygems";
/** A ticket system's status (worker/src/tickets/types.ts). */
export type TicketStatus = { id: string; name: string; type: "triage" | "backlog" | "unstarted" | "started" | "completed" | "canceled" };
/** Which ticket status Phil moves a ticket to at each step; null means no change (worker/src/ticket-sync/mapping.ts). */
export type TicketSyncSettings = {
  building: string | null;
  prOpened: string | null;
  prMerged: string | null;
  onFailure: { status: "keep" | "previous"; label: boolean; comment: boolean };
};
export type ProjectSettings = {
  ticketSync?: TicketSyncSettings;
  models?: Partial<Record<Step, string>>;
  trace?: boolean;
  logPayloads?: boolean;
  actionMode?: "cautious" | "trusted";
  buildBudgetUsd?: number;
  registries?: Registry[];
};
export type Project = {
  id: string;
  name: string;
  sourceKind: SourceKind;
  sourceRef: string;
  sourceParentRef?: string;
  repo: string;
  status: "active" | "paused";
  specMd: string;
  contextMd: string;
  policyMd: string;
  settings: ProjectSettings;
  icon: IconName;
  description: string;
  links: { name: string; url: string }[];
  /** When the project was archived; null while it is active. */
  archivedAt: number | null;
};
/** What create and update send. The new fields are optional; archiving goes through `archiveProject`. */
export type ProjectInput = Omit<Project, "id" | "sourceParentRef" | "icon" | "description" | "links" | "archivedAt"> & {
  sourceParentRef?: string | null;
  icon?: IconName;
  description?: string;
  links?: { name: string; url: string }[];
};

export type ItemState = "triaging" | "checking" | "waiting" | "ready" | "dropped" | "building" | "pr_open" | "failed" | "stopped" | "merged";
/** The states Phil is working an item in: they can be stopped (WORKING_STATES in the worker). */
export const WORKING_STATES: ItemState[] = ["triaging", "checking", "waiting", "ready", "building", "pr_open"];
/** Why an item is stuck with nothing scheduled (worker/src/db/repo.ts, NeedsAttention). */
export type NeedsAttention = "check_failed" | "parked" | "pr_closed" | null;
/** Whether an item's ticket updates are all delivered, still being retried, or given up on (worker/src/db/ticket-updates.ts). */
export type SyncState = "in_sync" | "retrying" | "failed";
export type Item = {
  id: string;
  projectId: string;
  sourceKind: SourceKind;
  externalId: string;
  externalKey: string;
  externalUrl: string;
  title: string;
  state: ItemState;
  path: "quick" | "full" | "high_risk" | null;
  pathReasons: string[];
  openQuestions: string[];
  threadId: string;
  costUsd: number;
  pendingSince: number | null;
  buildQueuedAt: number | null;
  updatedAt: number;
  createdAt: number;
  needsAttention: NeedsAttention;
  /** When the PR merged; null for items that haven't, and for old merges the factory didn't time. */
  mergedAt: number | null;
};
export type RunStatus = "queued" | "running" | "needs_you" | "held" | "stopped" | "failed" | "pr_open";
export type RunStage = "setup" | "plan" | "build" | "review" | "pr";
export type Run = {
  id: string;
  itemId: string;
  projectId: string;
  /** A build of the ticket, or a revision of the PR one opened (asked for in the chat). */
  kind: "build" | "revision";
  attempt: number;
  status: RunStatus;
  stage: RunStage;
  round: number;
  branch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  draft: boolean;
  budgetUsd: number;
  spentUsd: number;
  question: string | null;
  /** "budget" is this run's own limit; "factory_budget" is the factory-wide one (the run's question holds the paused text). */
  questionKind: "ask" | "budget" | "factory_budget" | null;
  nudges: string[];
  startedAt: number | null;
  endedAt: number | null;
  lastActivityAt: number | null;
  stageTimes: Partial<Record<RunStage, { start: number; end?: number }>>;
  outcome: string | null;
  branchPushed: boolean;
};
export type RunEvent = { id: number; runId: string; itemId: string; at: number; kind: string; text: string };
/** What the queue shows of an item's latest run (worker/src/db/repo.ts, RunSummary). */
export type RunSummary = {
  status: RunStatus;
  stage: RunStage;
  startedAt: number | null;
  lastActivityAt: number | null;
  endedAt: number | null;
  spentUsd: number;
  prUrl: string | null;
  draft: boolean;
  outcome: string | null;
  stuck: boolean;
  needsYou: boolean;
};
/** An item in the queue: its latest run, or null if it was never built. */
export type QueueItem = Item & {
  run: RunSummary | null;
  /** Why the factory budget holds the item (paused, or still waiting to start), from the worker; null otherwise. */
  budgetReason?: string | null;
  syncState?: SyncState;
};
/** An earlier attempt, as the item detail lists it. */
export type PastRun = Pick<Run, "id" | "attempt" | "kind" | "prNumber" | "status" | "outcome" | "spentUsd" | "startedAt" | "endedAt">;
export type ItemDetailResponse = {
  item: Item;
  events: ItemEvent[];
  modelCalls: ModelCall[];
  run: Run | null;
  /** The latest run's lines: the latest 500, or the next 500 after `after`. */
  feed: RunEvent[];
  runs: PastRun[];
  /** The item's ticket updates: `failed` are the ones given up on, with why. */
  sync: { state: SyncState; failed: { id: string; kind: string; lastError: string | null; createdAt: number }[] };
};
/** The steering verbs: POST /api/items/:id/<verb>. A refusal is a 409 and an unreachable build a 502, both with a safe `error`. */
export type BuildVerb = "start" | "stop" | "answer" | "nudge" | "retry" | "budget" | "sync";
/** The Stop dialog's body: the reason becomes the ticket's comment; statusId is one of the ticket's statuses, or null for no change. */
export type StopInput = { reason: string; statusId: string | null; keepInQueue: boolean };
export type ItemEvent = { id: string; itemId: string | null; at: number; kind: string; detail: Record<string, unknown> };
export type ModelCall = {
  id: string;
  itemId: string | null;
  chatId: string | null;
  step: Step;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  gatewayLogId: string | null;
  at: number;
};
export type Chat = { id: string; projectId: string; title: string; itemId: string | null; state: string; createdAt: number };
/** A file attached to a chat message (worker/src/chat/attachments.ts). `lines` is set for text files only. */
export type AttachmentRef = { id: string; name: string; kind: "text" | "image"; mime: string; size: number; lines: number | null };
/** One turn of a chat as the socket's history sends it; `attachments` is absent when there are none. */
export type ChatTurn = { role: "user" | "assistant"; text: string; attachments?: AttachmentRef[] };
/** The largest paste that goes into the message box; a longer one becomes a text file. */
export const PASTE_AS_FILE_CHARS = 4000;
/** The most files one message can carry. */
export const MAX_ATTACHMENTS = 5;

/** Where an attachment's file is served from (text as text/plain, images as themselves). */
export function attachmentUrl(id: string): string {
  return `/api/attachments/${encodeURIComponent(id)}`;
}

/** The factory budget and email alerts (worker/src/db/budget.ts, budget/ledger.ts). */
export type BudgetSettings = { weekLimitUsd: number; monthLimitUsd: number; thresholds: number[]; timezone: string };
export type NotifyEventKind = "budget_threshold" | "budget_reached" | "needs_you" | "pr_opened" | "build_failed" | "ticket_sync_failed";
export const NOTIFY_EVENT_KINDS: NotifyEventKind[] = ["budget_threshold", "budget_reached", "needs_you", "pr_opened", "build_failed", "ticket_sync_failed"];
export type NotificationSettings = { enabled: boolean; email: string; events: Record<NotifyEventKind, boolean> };
export type NotificationLog = {
  id: string;
  key: string;
  kind: string;
  subject: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  error: string | null;
  createdAt: number;
  sentAt: number | null;
};
export type Refusal = { limit: "week" | "month"; spentUsd: number; limitUsd: number; resetsAt: number; timezone: string };
export type LimitStatus = { spentUsd: number; limitUsd: number; holdsUsd: number; start: number; resetsAt: number; reached: boolean };
export type LedgerStatus = { week: LimitStatus; month: LimitStatus; timezone: string; reached: Refusal | null };
export type SpendBreakdown = {
  byProject: { projectId: string | null; name: string | null; costUsd: number; bySteps: Record<string, number> }[];
  byStepModel: { step: string; model: string; costUsd: number }[];
};
export type SpendResponse = { status: LedgerStatus; month: SpendBreakdown; week: SpendBreakdown };

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  // A server that never answers must not hang a page that polls: the request is aborted and rejects with
  // status 0, like a network error. Reads give up quickly; steering calls (which can wait on the build's
  // agent) get longer.
  const controller = new AbortController();
  init.signal = controller.signal;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, method === "GET" ? GET_TIMEOUT_MS : WRITE_TIMEOUT_MS);
  try {
    const response = await fetch(path, init);
    if (response.status === 401) {
      // The Access session ended: a reload sends the person to sign in again.
      try {
        window.location.reload();
      } catch {
        // not a real browser
      }
    }
    const data = (await response.json().catch(() => null)) as { error?: string } | null;
    if (!response.ok) throw new ApiError(response.status, data?.error ?? `request failed (${response.status})`);
    return data as T;
  } catch (err) {
    // The browser's own text ("signal is aborted without reason") means nothing to the person.
    if (timedOut) throw new ApiError(0, TIMED_OUT);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const GET_TIMEOUT_MS = 15_000;
const WRITE_TIMEOUT_MS = 30_000;
const TIMED_OUT = "The factory didn't answer in time. It may still have acted; check before trying again.";

export const api = {
  listProjects: async () => (await request<{ projects: Project[] }>("GET", "/api/projects")).projects,
  createProject: async (input: ProjectInput) => (await request<{ project: Project }>("POST", "/api/projects", input)).project,
  updateProject: async (id: string, patch: Partial<ProjectInput>) =>
    (await request<{ project: Project }>("PATCH", `/api/projects/${encodeURIComponent(id)}`, patch)).project,
  /** Archiving is refused with a 409 while items are in working states; it pauses the project. Unarchiving leaves it paused. */
  archiveProject: async (id: string, archived: boolean) =>
    (await request<{ project: Project }>("PATCH", `/api/projects/${encodeURIComponent(id)}`, { archived })).project,
  getTicketSync: (projectId: string) =>
    request<{ statuses: TicketStatus[]; settings: TicketSyncSettings; saved: boolean }>("GET", `/api/projects/${encodeURIComponent(projectId)}/ticket-sync`),
  listItems: async (projectId: string) =>
    (await request<{ items: QueueItem[] }>("GET", `/api/projects/${encodeURIComponent(projectId)}/items`)).items,
  /** `after` is the id of the last feed line already held: the response carries only the lines past it. */
  getItem: (id: string, after?: number) =>
    request<ItemDetailResponse>("GET", `/api/items/${encodeURIComponent(id)}${after === undefined ? "" : `?after=${after}`}`),
  steer: async (id: string, verb: BuildVerb, body?: Record<string, unknown>) => {
    await request<{ ok: true }>("POST", `/api/items/${encodeURIComponent(id)}/${verb}`, body);
  },
  /** The ticket's own statuses and the one before Phil started, for the Stop dialog. A 502 carries why they couldn't be read. */
  getTicketStatuses: (itemId: string) =>
    request<{ statuses: TicketStatus[]; defaultStatusId: string | null }>("GET", `/api/items/${encodeURIComponent(itemId)}/ticket-statuses`),
  stopWork: async (itemId: string, input: StopInput) => {
    await request<{ ok: true }>("POST", `/api/items/${encodeURIComponent(itemId)}/stop`, input);
  },
  getBudgetSettings: async () => (await request<{ budget: BudgetSettings }>("GET", "/api/settings/budget")).budget,
  putBudgetSettings: async (budget: BudgetSettings) => (await request<{ budget: BudgetSettings }>("PUT", "/api/settings/budget", budget)).budget,
  getNotificationSettings: async () => (await request<{ notifications: NotificationSettings }>("GET", "/api/settings/notifications")).notifications,
  putNotificationSettings: async (notifications: NotificationSettings) =>
    (await request<{ notifications: NotificationSettings }>("PUT", "/api/settings/notifications", notifications)).notifications,
  sendTestEmail: () => request<{ ok: boolean; error?: string }>("POST", "/api/settings/notifications/test"),
  listNotifications: async (limit = 20) =>
    (await request<{ notifications: NotificationLog[] }>("GET", `/api/notifications?limit=${limit}`)).notifications,
  getSpend: () => request<SpendResponse>("GET", "/api/spend"),
  createChat: async (projectId: string) =>
    (await request<{ chat: Chat }>("POST", `/api/projects/${encodeURIComponent(projectId)}/chats`)).chat,
  /** The raw file is the body (not JSON), so this doesn't go through `request`. A refusal throws an ApiError with the server's message. */
  uploadAttachment: async (projectId: string, file: Blob, name: string): Promise<AttachmentRef> => {
    const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}/attachments`, {
      method: "POST",
      headers: { "X-Filename": encodeURIComponent(name) },
      body: file,
      credentials: "same-origin",
    });
    const data = (await response.json().catch(() => null)) as { error?: string; attachment?: AttachmentRef } | null;
    if (!response.ok || !data?.attachment) throw new ApiError(response.status, data?.error ?? `request failed (${response.status})`);
    return data.attachment;
  },
};

export function chatSocketUrl(projectId: string): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}/api/projects/${encodeURIComponent(projectId)}/chat`;
}
