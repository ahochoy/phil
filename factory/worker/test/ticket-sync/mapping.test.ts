import { describe, expect, test } from "vitest";
import type { Project } from "../../src/db/repo";
import { PHIL_LABELS, STEP_LABELS, defaultTicketSync, failureSetting, resolveTicketSync, type TicketSyncSettings } from "../../src/ticket-sync/mapping";
import type { TicketStatus } from "../../src/tickets/types";

const LINEAR: TicketStatus[] = [
  { id: "s-backlog", name: "Backlog", type: "backlog" },
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-prog", name: "In Progress", type: "started" },
  { id: "s-rev", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
  { id: "s-cancel", name: "Canceled", type: "canceled" },
];

const project = (overrides: Partial<Project> = {}): Project => ({
  id: "p1",
  name: "Shop",
  sourceKind: "linear",
  sourceRef: "team-1",
  repo: "acme/shop",
  status: "active",
  specMd: "",
  contextMd: "",
  policyMd: "",
  settings: {},
  icon: "pebble",
  description: "",
  links: [],
  archivedAt: null,
  ...overrides,
});

describe("ticket sync mapping", () => {
  test("Linear defaults: first started, a started state named review, first completed", () => {
    expect(defaultTicketSync("linear", LINEAR)).toEqual({
      building: "s-prog",
      prOpened: "s-rev",
      prMerged: "s-done",
      onFailure: { status: "keep", label: true, comment: true },
    });
  });

  test("no review state means no status change for PR opened", () => {
    const withoutReview = LINEAR.filter((s) => s.id !== "s-rev");
    expect(defaultTicketSync("linear", withoutReview)).toMatchObject({ building: "s-prog", prOpened: null, prMerged: "s-done" });
  });

  test("a review state of another type is not used for PR opened, and a missing started or completed state gives null", () => {
    const odd: TicketStatus[] = [
      { id: "a", name: "Code Review", type: "unstarted" },
      { id: "b", name: "Ready", type: "backlog" },
    ];
    expect(defaultTicketSync("linear", odd)).toMatchObject({ building: null, prOpened: null, prMerged: null });
  });

  test("the review match ignores case", () => {
    const statuses: TicketStatus[] = [
      { id: "a", name: "Doing", type: "started" },
      { id: "b", name: "peer REVIEW", type: "started" },
    ];
    expect(defaultTicketSync("linear", statuses).prOpened).toBe("b");
  });

  test("GitHub defaults close on merge only", () => {
    expect(defaultTicketSync("github", [])).toEqual({
      building: null,
      prOpened: null,
      prMerged: "closed",
      onFailure: { status: "keep", label: true, comment: true },
    });
  });

  test("saved settings win and are reported as saved", () => {
    const saved: TicketSyncSettings = { building: "s-todo", prOpened: null, prMerged: "s-cancel", onFailure: { status: "previous", label: false, comment: true } };
    expect(resolveTicketSync(project({ settings: { ticketSync: saved } }), LINEAR)).toEqual({ settings: saved, saved: true });
    expect(resolveTicketSync(project(), LINEAR)).toEqual({ settings: defaultTicketSync("linear", LINEAR), saved: false });
  });

  test("failureSetting is the saved one, else the default, without needing statuses", () => {
    expect(failureSetting(project())).toEqual({ status: "keep", label: true, comment: true });
    const saved: TicketSyncSettings = { building: null, prOpened: null, prMerged: null, onFailure: { status: "previous", label: false, comment: false } };
    expect(failureSetting(project({ settings: { ticketSync: saved } }))).toEqual({ status: "previous", label: false, comment: false });
  });

  test("Phil's step labels", () => {
    expect(PHIL_LABELS).toEqual({ building: "phil-building", pr: "phil-pr", failed: "phil-failed" });
    expect(STEP_LABELS).toEqual(["phil-building", "phil-pr", "phil-failed"]);
  });
});
