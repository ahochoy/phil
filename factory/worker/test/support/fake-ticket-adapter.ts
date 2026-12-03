import type { PlanningOptions, Ticket, TicketAdapter, TicketChanges, TicketFilters } from "../../src/tickets/types";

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
  async postComment(_externalId: string, _body: string): Promise<{ id: string }> {
    throw new Error("not used");
  }
  async addLabel(): Promise<void> {
    throw new Error("not used");
  }
  async removeLabel(): Promise<void> {
    throw new Error("not used");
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
