export type Column = "incoming" | "next" | "progress" | "needs" | "review" | "done";

/** The board columns, in order. */
export const COLUMNS: Column[] = ["incoming", "next", "progress", "needs", "review", "done"];

export const COLUMN_LABEL: Record<Column, string> = {
  incoming: "Incoming",
  next: "Next up",
  progress: "In progress",
  needs: "Needs you",
  review: "In review",
  done: "Done",
};
