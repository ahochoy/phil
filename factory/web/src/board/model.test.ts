import { describe, expect, test } from "vitest";
import type { Item, QueueItem, RunSummary } from "../api";
import { item, project, runSummary } from "../test/utils";
import { boardColumn, DEFAULT_DONE_WINDOW, DONE_WINDOWS, isActiveProject, mergedTime, placeItems, projectChip, projectTone } from "./model";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-06T12:00:00Z");

function qi(over: Partial<Item> & { run?: RunSummary | null } = {}): QueueItem {
  const { run = null, ...rest } = over;
  return { ...item(rest), run };
}
const summary = (over: Partial<RunSummary> = {}) => runSummary(over);

describe("boardColumn", () => {
  test("triaging and checking are Incoming", () => {
    expect(boardColumn(qi({ state: "triaging" }))).toBe("incoming");
    expect(boardColumn(qi({ state: "checking" }))).toBe("incoming");
  });
  test("a ready item not yet queued is Incoming", () => {
    expect(boardColumn(qi({ state: "ready", buildQueuedAt: null }))).toBe("incoming");
  });
  test("a queued ready item is Next up", () => {
    expect(boardColumn(qi({ state: "ready", buildQueuedAt: 5 }))).toBe("next");
  });
  test("a building item whose run does not need the user is In progress", () => {
    expect(boardColumn(qi({ state: "building", run: summary() }))).toBe("progress");
    expect(boardColumn(qi({ state: "building", run: null }))).toBe("progress");
  });
  test("waiting is Needs you", () => {
    expect(boardColumn(qi({ state: "waiting" }))).toBe("needs");
  });
  test("a failed build is Needs you", () => {
    expect(boardColumn(qi({ state: "failed" }))).toBe("needs");
  });
  test.each(["check_failed", "parked", "pr_closed"] as const)("needsAttention %s is Needs you", (needsAttention) => {
    expect(boardColumn(qi({ state: "ready", needsAttention }))).toBe("needs");
  });
  test("pr_open is In review", () => {
    expect(boardColumn(qi({ state: "pr_open" }))).toBe("review");
  });
  test("merged is Done", () => {
    expect(boardColumn(qi({ state: "merged" }))).toBe("done");
  });
  test("stopped and dropped have no column", () => {
    expect(boardColumn(qi({ state: "stopped" }))).toBeNull();
    expect(boardColumn(qi({ state: "dropped" }))).toBeNull();
    expect(boardColumn(qi({ state: "stopped", needsAttention: "parked", run: summary({ needsYou: true }) }))).toBeNull();
  });
  test("Needs you wins over every other column", () => {
    expect(boardColumn(qi({ state: "failed", needsAttention: "pr_closed" }))).toBe("needs");
    expect(boardColumn(qi({ state: "building", run: summary({ needsYou: true }) }))).toBe("needs");
    expect(boardColumn(qi({ state: "pr_open", run: summary({ needsYou: true }) }))).toBe("needs");
  });
  test("a merged item stays Done even with a stale needs-you run", () => {
    expect(boardColumn(qi({ state: "merged", run: summary({ needsYou: true }), needsAttention: "pr_closed" }))).toBe("done");
  });
});

describe("done windows", () => {
  test("labels and default", () => {
    expect(DONE_WINDOWS.map((w) => [w.value, w.label, w.ms])).toEqual([
      ["24h", "Last 24 hours", DAY],
      ["3d", "Last 3 days", 3 * DAY],
      ["7d", "Last 7 days", 7 * DAY],
      ["30d", "Last 30 days", 30 * DAY],
    ]);
    expect(DEFAULT_DONE_WINDOW).toBe("3d");
  });
});

describe("mergedTime", () => {
  test("uses mergedAt when set, else updatedAt", () => {
    expect(mergedTime(item({ mergedAt: 7, updatedAt: 9 }))).toBe(7);
    expect(mergedTime(item({ mergedAt: null, updatedAt: 9 }))).toBe(9);
  });
});

describe("placeItems", () => {
  test("a merged item with no merge time places by its last update", () => {
    const placed = placeItems([qi({ state: "merged", mergedAt: null, updatedAt: NOW - 3_600_000 })], "24h", NOW);
    expect(placed.done).toHaveLength(1);
  });
  test("Done drops merges older than the window", () => {
    const placed = placeItems([qi({ state: "merged", mergedAt: NOW - 4 * DAY })], "3d", NOW);
    expect(placed.done).toHaveLength(0);
  });
  test("Done keeps merges inside the window, newest merge first", () => {
    const placed = placeItems(
      [
        qi({ id: "old", state: "merged", mergedAt: NOW - 2 * DAY }),
        qi({ id: "new", state: "merged", mergedAt: NOW - 1000 }),
        qi({ id: "gone", state: "merged", mergedAt: NOW - 5 * DAY }),
      ],
      "3d",
      NOW,
    );
    expect(placed.done.map((i) => i.id)).toEqual(["new", "old"]);
  });
  test('the "all" window keeps every merge, newest merge first', () => {
    const placed = placeItems(
      [
        qi({ id: "old", state: "merged", mergedAt: NOW - 400 * DAY }),
        qi({ id: "new", state: "merged", mergedAt: NOW - 1000 }),
      ],
      "all",
      NOW,
    );
    expect(placed.done.map((i) => i.id)).toEqual(["new", "old"]);
  });
  test("Next up is oldest queued first", () => {
    const placed = placeItems(
      [qi({ id: "b", state: "ready", buildQueuedAt: 2 }), qi({ id: "a", state: "ready", buildQueuedAt: 1 })],
      "3d",
      NOW,
    );
    expect(placed.next.map((i) => i.id)).toEqual(["a", "b"]);
  });
  test("In progress, Needs you, In review and Incoming order by last update, newest first", () => {
    const placed = placeItems(
      [
        qi({ id: "p1", state: "building", updatedAt: 1 }),
        qi({ id: "p2", state: "building", updatedAt: 2 }),
        qi({ id: "n1", state: "waiting", updatedAt: 1 }),
        qi({ id: "n2", state: "failed", updatedAt: 2 }),
        qi({ id: "r1", state: "pr_open", updatedAt: 1 }),
        qi({ id: "r2", state: "pr_open", updatedAt: 2 }),
        qi({ id: "i1", state: "checking", updatedAt: 1 }),
        qi({ id: "i2", state: "triaging", updatedAt: 2 }),
      ],
      "3d",
      NOW,
    );
    expect(placed.progress.map((i) => i.id)).toEqual(["p2", "p1"]);
    expect(placed.needs.map((i) => i.id)).toEqual(["n2", "n1"]);
    expect(placed.review.map((i) => i.id)).toEqual(["r2", "r1"]);
    expect(placed.incoming.map((i) => i.id)).toEqual(["i2", "i1"]);
  });
  test("stopped and dropped items are left out and every column is present", () => {
    const placed = placeItems([qi({ state: "stopped" }), qi({ state: "dropped" })], "3d", NOW);
    expect(placed).toEqual({ incoming: [], next: [], progress: [], needs: [], review: [], done: [] });
  });
});

describe("projectTone", () => {
  test("archived wins", () => {
    expect(projectTone([qi({ state: "waiting" })], { ...project, archivedAt: 1 })).toBe("archived");
  });
  test("any Needs you item makes it needs, ahead of review", () => {
    expect(projectTone([qi({ state: "pr_open" }), qi({ state: "failed" })], project)).toBe("needs");
  });
  test("any In review item makes it review", () => {
    expect(projectTone([qi({ state: "pr_open" }), qi({ state: "building" })], project)).toBe("review");
  });
  test("otherwise default", () => {
    expect(projectTone([qi({ state: "building" }), qi({ state: "merged" })], project)).toBe("default");
    expect(projectTone([], project)).toBe("default");
  });
});

describe("projectChip", () => {
  test("a Needs you item gives the needs chip", () => {
    expect(projectChip([qi({ state: "waiting" }), qi({ state: "pr_open" })])).toEqual({ tone: "needs", label: "Needs you" });
  });
  test("projectChip counts reviews", () => {
    expect(projectChip([qi({ state: "pr_open" }), qi({ state: "pr_open" })])).toEqual({ tone: "review", label: "2 to review" });
  });
  test("otherwise On track", () => {
    expect(projectChip([qi({ state: "building" })])).toEqual({ tone: "outline", label: "On track" });
  });
});

describe("isActiveProject", () => {
  test("not archived means active, paused included", () => {
    expect(isActiveProject(project)).toBe(true);
    expect(isActiveProject({ ...project, status: "paused" })).toBe(true);
    expect(isActiveProject({ ...project, archivedAt: 5 })).toBe(false);
  });
});
