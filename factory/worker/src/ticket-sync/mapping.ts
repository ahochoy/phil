import type { Project, SourceKind } from "../db/repo";
import type { TicketStatus } from "../tickets/types";

export type FailureSetting = { status: "keep" | "previous"; label: boolean; comment: boolean };

// Status ids to move a ticket to at each step; null means no status change, and the step's label
// (PHIL_LABELS) marks it instead.
export type TicketSyncSettings = { building: string | null; prOpened: string | null; prMerged: string | null; onFailure: FailureSetting };

export const PHIL_LABELS = { building: "phil-building", pr: "phil-pr", failed: "phil-failed" } as const;
export const STEP_LABELS: string[] = Object.values(PHIL_LABELS);

const DEFAULT_FAILURE: FailureSetting = { status: "keep", label: true, comment: true };

/**
 * What a project does until it saves its own mapping. `statuses` come from adapter.listStatuses()
 * (Linear: by position). Linear: building is the first started state, PR opened the first started state
 * named like a review, PR merged the first completed state. GitHub: close the issue when the PR merges.
 */
export function defaultTicketSync(kind: SourceKind, statuses: TicketStatus[]): TicketSyncSettings {
  if (kind === "github") return { building: null, prOpened: null, prMerged: "closed", onFailure: { ...DEFAULT_FAILURE } };
  const started = statuses.filter((s) => s.type === "started");
  return {
    building: started[0]?.id ?? null,
    prOpened: started.find((s) => /review/i.test(s.name))?.id ?? null,
    prMerged: statuses.find((s) => s.type === "completed")?.id ?? null,
    onFailure: { ...DEFAULT_FAILURE },
  };
}

/** The project's saved mapping, or the default for its ticket system. */
export function resolveTicketSync(project: Project, statuses: TicketStatus[]): { settings: TicketSyncSettings; saved: boolean } {
  const saved = project.settings.ticketSync;
  if (saved) return { settings: saved, saved: true };
  return { settings: defaultTicketSync(project.sourceKind, statuses), saved: false };
}

/** What happens to a ticket when a build fails. Needs no statuses: the default never names one. */
export function failureSetting(project: Project): FailureSetting {
  return project.settings.ticketSync?.onFailure ?? { ...DEFAULT_FAILURE };
}
