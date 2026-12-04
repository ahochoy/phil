import type { SourceKind } from "../db/repo";

export type TicketComment = {
  id: string;
  author: { id: string; isBot: boolean };
  body: string;
  createdAt: string;
  // Whether the author is one of the ticket's people. GitHub: the comment's author_association is
  // OWNER, MEMBER or COLLABORATOR. Linear: a workspace user who isn't a guest (not a bot actor or a
  // comment synced from outside). An untrusted
  // comment is shown to the model as not authoritative (judge.ts, ticketText).
  trusted: boolean;
};

export type Ticket = {
  externalId: string;
  externalKey: string;
  url: string;
  title: string;
  body: string;
  labels: string[];
  state: "open" | "closed";
  // Who opened it, for people to read (the chat's confirm card): GitHub's login, Linear's creator
  // name. "unknown" when the system doesn't say.
  author: string;
  comments: TicketComment[];
  planning: TicketPlanning;
};

export type Ref = { id: string; name: string };

// Linear's scale: 0 none, 1 urgent, 2 high, 3 medium, 4 low.
export type Priority = 0 | 1 | 2 | 3 | 4;

// Where a ticket sits in the plan. GitHub has no priority, cycle, project or estimate, so those are
// null there; its milestone (id = the milestone number) is the only planning field it carries.
export type TicketPlanning = {
  status: string | null;
  priority: Priority | null;
  estimate: number | null;
  dueDate: string | null;
  project: Ref | null;
  milestone: Ref | null;
  cycle: (Ref & { number: number }) | null;
  updatedAt: string;
};

export type TicketFilters = {
  status?: string;
  priority?: Priority;
  projectId?: string | "none";
  cycleId?: string | "current" | "none";
  milestoneId?: string | "none";
  label?: string;
  dueBefore?: string;
  sort?: "priority" | "updated";
  limit?: number;
};

export type PlanningOptions = {
  projects: Array<Ref & { milestones: Ref[] }>;
  cycles: Array<Ref & { number: number; startsAt: string; endsAt: string; current: boolean }>;
  // GitHub's repo milestones; empty on Linear (theirs sit under projects).
  milestones: Ref[];
  labels: string[];
};

// A change to a ticket's plan. Undefined leaves a field as it is; null clears it. Labels are names,
// matched case-insensitively among the ones that already exist (never created).
export type TicketChanges = {
  priority?: Priority;
  projectId?: string | null;
  cycleId?: string | null;
  milestoneId?: string | null;
  dueDate?: string | null; // YYYY-MM-DD
  addLabels?: string[];
  removeLabels?: string[];
};

export type TicketEvent = {
  deliveryId: string;
  kind: "mention" | "labeled" | "unlabeled" | "commented" | "edited" | "closed" | "reopened" | "moved" | "deleted";
  source: { kind: SourceKind; ref: string; parentRef?: string };
  ticket: { externalId: string; externalKey: string; url: string; title: string };
  // trusted: someone who may make Phil work (wake an item, spend on a mention). GitHub: the author
  // association is OWNER, MEMBER or COLLABORATOR. Linear: a workspace user who isn't a guest, a
  // deactivated account or an app (looked up in the webhook route; never a bot or integration actor).
  actor: { id: string; isBot: boolean; isPhil: boolean; trusted: boolean };
  commentId?: string;
  commentBody?: string;
  label?: string;
  // The state the ticket is in now: set on a Linear `moved` and `closed`.
  status?: TicketStatus;
};

// A pull request Phil opened was merged or closed (GitHub's `pull_request` `closed`). `repo` is owner/repo,
// lowercased; `branch` is the PR's head branch.
export type PrEvent = { kind: "pr_closed"; deliveryId: string; repo: string; prNumber: number; prUrl: string; merged: boolean; branch: string };

// Linear's workflow-state types, which GitHub's two states map onto. Linear's "duplicate" counts as canceled.
export type StatusType = "triage" | "backlog" | "unstarted" | "started" | "completed" | "canceled";
export type TicketStatus = { id: string; name: string; type: StatusType };

export interface TicketAdapter {
  getTicket(externalId: string): Promise<Ticket>;
  /** Open tickets matching the text; closed ones too with `includeClosed`. */
  searchTickets(text: string, opts: { limit: number; includeClosed?: boolean }): Promise<Ticket[]>;
  recentOpenTickets(limit: number): Promise<Ticket[]>;
  createTicket(input: { title: string; body: string; labels: string[] }): Promise<Ticket>;
  /**
   * With a `key`, the comment can be found again by hasComment (Linear: a UUID derived from the key is
   * the comment's id; GitHub: a hidden marker in the body), so a retried delivery can tell it already posted.
   */
  postComment(externalId: string, body: string, opts?: { key?: string }): Promise<{ id: string }>;
  /** The statuses a ticket can be in: Linear's team states by position; GitHub's open and closed. */
  listStatuses(): Promise<TicketStatus[]>;
  /** The ticket's current status. A missing or out-of-scope ticket is a TicketApiError with status 404. */
  getStatus(externalId: string): Promise<TicketStatus>;
  /** Moves the ticket to a status listStatuses names; throws ChangeRefusedError for any other id. */
  setStatus(externalId: string, statusId: string): Promise<void>;
  /** The comment posted with this key, if one exists (GitHub looks only at comments updated since `since`, epoch ms). */
  hasComment(externalId: string, key: string, since: number): Promise<{ id: string } | null>;
  addLabel(externalId: string, label: string): Promise<void>;
  removeLabel(externalId: string, label: string): Promise<void>;
  /** A ticket by the key people use (Linear `HHA-12`; GitHub `#12`, `12` or `owner/repo#12` for this repo). Null when missing or out of scope. */
  findTicket(key: string): Promise<Ticket | null>;
  /** Open tickets only. `limit` defaults to 20 and is capped at 50. */
  listTickets(filters: TicketFilters): Promise<Ticket[]>;
  listPlanning(): Promise<PlanningOptions>;
  /**
   * Proves the ticket and everything the changes name are in this project's scope, with no writes.
   * Throws ChangeRefusedError (or UnsupportedError for a field the system lacks).
   */
  validateChanges(externalId: string, changes: TicketChanges): Promise<void>;
  /** Validates as validateChanges does, then applies the changes and returns the updated ticket. */
  updateTicket(externalId: string, changes: TicketChanges): Promise<Ticket>;
}

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 50;

export function listLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(limit)));
}

/** Thrown when a filter or field has no counterpart in the ticket system (GitHub has no priority, cycle or project). */
export class UnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedError";
  }
}

/**
 * Thrown when a ticket change is refused: the ticket or something it names is out of scope, or a value
 * is malformed. The message is shown to the model and the user, so it says what was wrong in plain words.
 */
export class ChangeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChangeRefusedError";
  }
}

/**
 * Thrown by the adapters' HTTP helpers when a ticket system answers with an error. `status` is the HTTP
 * status (null for a GraphQL error on an HTTP 200); `retryable` says whether trying again can help.
 */
export class TicketApiError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.name = "TicketApiError";
    this.status = status;
    this.retryable = retryable;
  }
}

/** HTTP 408, 429 and 5xx are worth retrying; any other status is not. */
export function httpStatusRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * Whether a failed ticket-system call is worth another try: a TicketApiError says so itself; a refused
 * or unsupported change never is; anything else (a fetch rejection, a network error) is.
 */
export function isRetryable(err: unknown): boolean {
  if (err instanceof TicketApiError) return err.retryable;
  if (err instanceof ChangeRefusedError || err instanceof UnsupportedError) return false;
  return true;
}

/** Labels a change names, trimmed and without repeats (case-insensitive). */
export function changeLabels(names: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names ?? []) {
    const name = raw.trim();
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    out.push(name);
  }
  return out;
}

/**
 * The checks that need no lookup, shared by both adapters: the phil label is changed only by picking a
 * ticket up (it starts and stops work), and a due date must be a real calendar date.
 */
export function refuseLocally(changes: TicketChanges): void {
  for (const name of [...changeLabels(changes.addLabels), ...changeLabels(changes.removeLabels)]) {
    // No label is named like a path step: GitHub puts the name in the URL, where "." and ".." would
    // climb to another endpoint. A "/" is fine (labels like area/ui are common): GitHub's lookup
    // encodes it (%2F), so it stays in one path step, and Linear takes names as variables.
    if (name === "" || name === "." || name === "..") throw new ChangeRefusedError(`There's no label named ${name}.`);
    refusePhilLabel(name);
  }
  if (changes.dueDate !== undefined && changes.dueDate !== null && !isCalendarDate(changes.dueDate)) {
    throw new ChangeRefusedError("Due date must be YYYY-MM-DD.");
  }
}

/** The phil label starts and stops work, so a change may never add or remove it. */
export function refusePhilLabel(name: string): void {
  if (name.trim().toLowerCase() === "phil") throw new ChangeRefusedError("The phil label is changed by picking up, not directly.");
}

function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Thrown when a signed webhook has no delivery ID: dedup keys on it, so it can't be accepted. */
export class MissingDeliveryError extends Error {
  constructor(message = "missing webhook delivery id") {
    super(message);
    this.name = "MissingDeliveryError";
  }
}

/** Thrown when a webhook's signature is missing or does not match. */
export class BadSignatureError extends Error {
  constructor(message = "bad webhook signature") {
    super(message);
    this.name = "BadSignatureError";
  }
}
