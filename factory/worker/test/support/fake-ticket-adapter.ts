import { ChangeRefusedError, TicketApiError, type PlanningOptions, type Ticket, type TicketAdapter, type TicketChanges, type TicketFilters, type TicketStatus } from "../../src/tickets/types";

export const LINEAR_STATUSES: TicketStatus[] = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-prog", name: "In Progress", type: "started" },
  { id: "s-rev", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];

// The adapter methods whose next call can be made to fail with failNext.
export type FakeMethod = "listStatuses" | "getStatus" | "setStatus" | "postComment" | "hasComment" | "addLabel" | "removeLabel";

export function linearTicket(n: number, overrides: Partial<Ticket> = {}): Ticket {
  return {
    externalId: `issue-${n}`,
    externalKey: `HHA-${n}`,
    url: `https://linear.app/acme/issue/HHA-${n}`,
    title: `Ticket ${n}`,
    body: `Body of ticket ${n}.`,
    labels: [],
    state: "open",
    author: "alice",
    comments: [],
    planning: { status: "Backlog", priority: null, estimate: null, dueDate: null, project: null, milestone: null, cycle: null, updatedAt: "" },
    ...overrides,
  };
}

export const PLANNING: PlanningOptions = {
  projects: [{ id: "proj-1", name: "Checkout", milestones: [{ id: "ms-1", name: "Beta" }] }],
  cycles: [
    { id: "cyc-12", name: "Cycle 12", number: 12, startsAt: "2026-11-30", endsAt: "2026-12-14", current: true },
    { id: "cyc-13", name: "Cycle 13", number: 13, startsAt: "2026-12-14", endsAt: "2026-12-28", current: false },
  ],
  milestones: [],
  labels: ["bug", "ui"],
};

// A ticket system in memory that records every write. Tickets are found by key or external ID.
export class FakeTicketAdapter implements TicketAdapter {
  tickets: Ticket[] = [];
  listed: Ticket[] = [];
  searched: Ticket[] = [];
  planning: PlanningOptions = PLANNING;
  readonly validated: { externalId: string; changes: TicketChanges }[] = [];
  readonly updates: { externalId: string; changes: TicketChanges }[] = [];
  readonly listCalls: TicketFilters[] = [];
  readonly searchCalls: { text: string; opts: { limit: number; includeClosed?: boolean } }[] = [];
  // Thrown by validateChanges (and so by updateTicket) when set.
  refuse: Error | null = null;
  // How many of the next updateTicket calls fail.
  failUpdates = 0;
  // The workflow states listStatuses returns, and where each ticket sits (by status id; a ticket not
  // listed is in the first state). setStatus moves it and records the call.
  statuses: TicketStatus[] = structuredClone(LINEAR_STATUSES);
  readonly statusOf = new Map<string, string>();
  readonly statusSets: { externalId: string; statusId: string }[] = [];
  // Every comment posted, in order; `key` is set when posted with one. `at` comes from `clock`.
  readonly postedComments: { externalId: string; body: string; id: string; key?: string; at: number }[] = [];
  readonly labelCalls: { externalId: string; label: string; op: "add" | "remove" }[] = [];
  clock: () => number = () => Date.now();
  private injected = new Map<FakeMethod, unknown[]>();
  private nextCommentId = 1;

  /** Makes the next `times` calls of `method` throw `error` (default a retryable TicketApiError, as a 503 would be). */
  failNext(method: FakeMethod, error: unknown = new TicketApiError("ticket system is down", 503, true), times = 1): void {
    this.injected.set(method, [...(this.injected.get(method) ?? []), ...Array<unknown>(times).fill(error)]);
  }
  private maybeFail(method: FakeMethod): void {
    const queue = this.injected.get(method);
    if (queue?.length) throw queue.shift();
  }

  private byKey(key: string): Ticket | undefined {
    return this.tickets.find((t) => t.externalKey.toUpperCase() === key.trim().toUpperCase());
  }
  async getTicket(externalId: string): Promise<Ticket> {
    const found = this.tickets.find((t) => t.externalId === externalId);
    if (!found) throw new Error("not found");
    return structuredClone(found);
  }
  async searchTickets(text: string, opts: { limit: number; includeClosed?: boolean }): Promise<Ticket[]> {
    this.searchCalls.push({ text, opts });
    return structuredClone(this.searched);
  }
  async recentOpenTickets(): Promise<Ticket[]> {
    return [];
  }
  async createTicket(): Promise<Ticket> {
    throw new Error("not used");
  }
  async postComment(externalId: string, body: string, opts?: { key?: string }): Promise<{ id: string }> {
    this.maybeFail("postComment");
    const id = `comment-${this.nextCommentId++}`;
    this.postedComments.push({ externalId, body, id, ...(opts?.key !== undefined ? { key: opts.key } : {}), at: this.clock() });
    return { id };
  }
  async listStatuses(): Promise<TicketStatus[]> {
    this.maybeFail("listStatuses");
    return structuredClone(this.statuses);
  }
  async getStatus(externalId: string): Promise<TicketStatus> {
    this.maybeFail("getStatus");
    if (!this.tickets.some((t) => t.externalId === externalId)) throw new TicketApiError("ticket not found", 404, false);
    const id = this.statusOf.get(externalId) ?? this.statuses[0].id;
    const status = this.statuses.find((s) => s.id === id);
    if (!status) throw new Error(`fake status ${id} is not in statuses`);
    return structuredClone(status);
  }
  async setStatus(externalId: string, statusId: string): Promise<void> {
    this.maybeFail("setStatus");
    if (!this.statuses.some((s) => s.id === statusId)) throw new ChangeRefusedError("That status isn't one of this team's.");
    this.statusSets.push({ externalId, statusId });
    this.statusOf.set(externalId, statusId);
  }
  async hasComment(externalId: string, key: string, since: number): Promise<{ id: string } | null> {
    this.maybeFail("hasComment");
    const found = this.postedComments.find((c) => c.externalId === externalId && c.key === key && c.at >= since);
    return found ? { id: found.id } : null;
  }
  async addLabel(externalId: string, label: string): Promise<void> {
    this.maybeFail("addLabel");
    this.labelCalls.push({ externalId, label, op: "add" });
    const ticket = this.tickets.find((t) => t.externalId === externalId);
    if (ticket && !ticket.labels.includes(label)) ticket.labels.push(label);
  }
  async removeLabel(externalId: string, label: string): Promise<void> {
    this.maybeFail("removeLabel");
    this.labelCalls.push({ externalId, label, op: "remove" });
    const ticket = this.tickets.find((t) => t.externalId === externalId);
    if (ticket) ticket.labels = ticket.labels.filter((l) => l !== label);
  }
  async findTicket(key: string): Promise<Ticket | null> {
    const found = this.byKey(key);
    return found ? structuredClone(found) : null;
  }
  async listTickets(filters: TicketFilters): Promise<Ticket[]> {
    this.listCalls.push(filters);
    return structuredClone(this.listed);
  }
  async listPlanning(): Promise<PlanningOptions> {
    return structuredClone(this.planning);
  }
  async validateChanges(externalId: string, changes: TicketChanges): Promise<void> {
    this.validated.push({ externalId, changes });
    if (this.refuse) throw this.refuse;
  }
  async updateTicket(externalId: string, changes: TicketChanges): Promise<Ticket> {
    if (this.refuse) throw this.refuse;
    if (this.failUpdates-- > 0) throw new Error("ticket system is down");
    this.updates.push({ externalId, changes });
    return this.getTicket(externalId);
  }
}
