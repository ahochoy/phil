// The board's model: which column each item sits in, and the roll-ups the project screens show.
// The rules are the spec's "Board columns and item states".
import type { Item, Project, QueueItem } from "../api";
import { COLUMNS, type Column } from "../ui/columns";

/** The column an item sits in, or null when it is only in History (stopped, dropped). */
export function boardColumn(item: QueueItem): Column | null {
  if (item.state === "stopped" || item.state === "dropped") return null;
  if (item.state === "merged") return "done";
  // Needs you wins over every other column.
  if (item.run?.needsYou || item.needsAttention || item.state === "waiting" || item.state === "failed") return "needs";
  switch (item.state) {
    case "triaging":
    case "checking":
      return "incoming";
    case "ready":
      return item.buildQueuedAt === null ? "incoming" : "next";
    case "building":
      return "progress";
    case "pr_open":
      return "review";
  }
}

export type DoneWindow = "24h" | "3d" | "7d" | "30d";
const DAY_MS = 86_400_000;
export const DONE_WINDOWS: { value: DoneWindow; label: string; ms: number }[] = [
  { value: "24h", label: "Last 24 hours", ms: DAY_MS },
  { value: "3d", label: "Last 3 days", ms: 3 * DAY_MS },
  { value: "7d", label: "Last 7 days", ms: 7 * DAY_MS },
  { value: "30d", label: "Last 30 days", ms: 30 * DAY_MS },
];
export const DEFAULT_DONE_WINDOW: DoneWindow = "3d";

/** When an item merged; items merged before the factory recorded it fall back to their last update. */
export function mergedTime(item: Item): number {
  return item.mergedAt ?? item.updatedAt;
}

/** Splits items into the six columns. Stopped and dropped items are left out. */
export function placeItems(items: QueueItem[], window: DoneWindow | "all", now: number): Record<Column, QueueItem[]> {
  const placed = Object.fromEntries(COLUMNS.map((column) => [column, [] as QueueItem[]])) as Record<Column, QueueItem[]>;
  for (const item of items) {
    const column = boardColumn(item);
    if (column) placed[column].push(item);
  }
  // "all" (the projects list's all-time count) keeps every merge.
  const span = window === "all" ? Infinity : (DONE_WINDOWS.find((w) => w.value === window)?.ms ?? DAY_MS);
  placed.done = placed.done.filter((item) => mergedTime(item) >= now - span).sort((a, b) => mergedTime(b) - mergedTime(a));
  // Next up is the build order: oldest queued first (a queued item always has buildQueuedAt).
  placed.next.sort((a, b) => (a.buildQueuedAt ?? 0) - (b.buildQueuedAt ?? 0));
  for (const column of ["incoming", "progress", "needs", "review"] as const) {
    placed[column].sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return placed;
}

/** How a project's icon is coloured: archived, then any Needs you item, then any In review item. */
export function projectTone(items: QueueItem[], project: Project): "default" | "needs" | "review" | "archived" {
  if (project.archivedAt !== null) return "archived";
  const columns = items.map(boardColumn);
  if (columns.includes("needs")) return "needs";
  if (columns.includes("review")) return "review";
  return "default";
}

/** The status chip on a project's card and row. */
export function projectChip(items: QueueItem[]): { tone: "needs" | "review" | "outline"; label: string } {
  const columns = items.map(boardColumn);
  if (columns.includes("needs")) return { tone: "needs", label: "Needs you" };
  const reviews = columns.filter((column) => column === "review").length;
  if (reviews > 0) return { tone: "review", label: `${reviews} to review` };
  return { tone: "outline", label: "On track" };
}

/** Paused projects count as active; only archived ones don't. */
export function isActiveProject(project: Project): boolean {
  return project.archivedAt === null;
}
