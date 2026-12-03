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
  milestoneId?: string;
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

export type TicketEvent = {
  deliveryId: string;
  kind: "mention" | "labeled" | "unlabeled" | "commented" | "edited" | "closed" | "reopened";
  source: { kind: SourceKind; ref: string; parentRef?: string };
  ticket: { externalId: string; externalKey: string; url: string; title: string };
  // trusted: someone who may make Phil work (wake an item, spend on a mention). GitHub: the author
  // association is OWNER, MEMBER or COLLABORATOR. Linear: a workspace user who isn't a guest, a
  // deactivated account or an app (looked up in the webhook route; never a bot or integration actor).
  actor: { id: string; isBot: boolean; isPhil: boolean; trusted: boolean };
  commentId?: string;
  commentBody?: string;
  label?: string;
};

export interface TicketAdapter {
  getTicket(externalId: string): Promise<Ticket>;
  searchTickets(text: string, opts: { open: true; limit: number }): Promise<Ticket[]>;
  recentOpenTickets(limit: number): Promise<Ticket[]>;
  createTicket(input: { title: string; body: string; labels: string[] }): Promise<Ticket>;
  postComment(externalId: string, body: string): Promise<{ id: string }>;
  addLabel(externalId: string, label: string): Promise<void>;
  removeLabel(externalId: string, label: string): Promise<void>;
  /** A ticket by the key people use (Linear `HHA-12`; GitHub `#12`, `12` or `owner/repo#12` for this repo). Null when missing or out of scope. */
  findTicket(key: string): Promise<Ticket | null>;
  /** Open tickets only. `limit` defaults to 20 and is capped at 50. */
  listTickets(filters: TicketFilters): Promise<Ticket[]>;
  listPlanning(): Promise<PlanningOptions>;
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
