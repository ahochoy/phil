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
