import { describe, expect, test } from "vitest";
import { buildFailedUpdates, buildStartedUpdates, needsYouUpdates, prOpenedUpdates, retryUpdates } from "../../src/ticket-sync/events";

describe("ticket events", () => {
  test("a build starting moves the ticket to building and says so", () => {
    expect(buildStartedUpdates("r1")).toEqual([
      { key: "run:r1:start:status", kind: "status", step: "building" },
      { key: "run:r1:start:comment", kind: "comment", body: "Started building." },
    ]);
  });

  test("a pause is one comment with the reason and the item's link, keyed by its number", () => {
    expect(needsYouUpdates("r1", 2, "Which page?", "item-9")).toEqual([
      {
        key: "run:r1:pause:2",
        kind: "comment",
        body: "Phil is waiting on you: Which page?\n\nAnswer in the factory: https://factory.philagent.dev/items/item-9",
      },
    ]);
  });

  test("an opened PR drops the building label, sets the PR step and comments", () => {
    expect(prOpenedUpdates("r1", "https://github.com/o/r/pull/7")).toEqual([
      { key: "run:r1:pr:unlabel", kind: "remove_label", label: "phil-building" },
      { key: "run:r1:pr:status", kind: "status", step: "pr_opened" },
      { key: "run:r1:pr:comment", kind: "comment", body: "PR opened: https://github.com/o/r/pull/7" },
    ]);
  });

  test("buildFailedUpdates honours each failure switch", () => {
    const url = "https://factory.philagent.dev/items/item-9";
    // The default: keep the status, add the label, comment.
    expect(buildFailedUpdates("r1", "Check failed", "item-9", { status: "keep", label: true, comment: true })).toEqual([
      { key: "run:r1:failed:label", kind: "add_label", label: "phil-failed" },
      { key: "run:r1:failed:comment", kind: "comment", body: `Phil's build failed: Check failed\n\nDetails: ${url}` },
    ]);
    // Back to the previous status too.
    expect(buildFailedUpdates("r1", "Check failed", "item-9", { status: "previous", label: true, comment: true }).map((u) => u.key)).toEqual([
      "run:r1:failed:status",
      "run:r1:failed:label",
      "run:r1:failed:comment",
    ]);
    expect(buildFailedUpdates("r1", "x", "item-9", { status: "previous", label: false, comment: false })).toEqual([
      { key: "run:r1:failed:status", kind: "status", step: "previous" },
    ]);
    expect(buildFailedUpdates("r1", "x", "item-9", { status: "keep", label: false, comment: false })).toEqual([]);
  });

  test("a retry removes the failed label and says Retrying., keyed by the new attempt", () => {
    expect(retryUpdates("item-9", 3)).toEqual([
      { key: "item:item-9:retry:3:unlabel", kind: "remove_label", label: "phil-failed" },
      { key: "item:item-9:retry:3:comment", kind: "comment", body: "Retrying." },
    ]);
  });
});
