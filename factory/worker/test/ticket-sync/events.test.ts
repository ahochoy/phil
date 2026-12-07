import { describe, expect, test } from "vitest";
import {
  buildFailedUpdates,
  buildStartedUpdates,
  needsYouUpdates,
  prOpenedUpdates,
  retryUpdates,
  revisionEndedUpdates,
  ticketSafe,
} from "../../src/ticket-sync/events";

describe("ticketSafe", () => {
  test.each([
    ["a GitHub token", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a GitHub OAuth token", "gho_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a GitHub server token", "ghs_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a GitHub user token", "ghu_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a GitHub refresh token", "ghr_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a fine-grained token", "github_pat_11ABCDEFG0abcdefghij_klmnopqrstuvwxyz0123456789"],
    ["an sk key", "sk-abcdefghijklmnopqrstuvwxyz0123456789"],
    ["an OpenRouter key", "sk-or-v1-abcdefghijklmnopqrstuvwxyz0123456789"],
    ["an Anthropic key", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz-0123456789"],
    ["a Linear API key", "lin_api_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["a Linear OAuth token", "lin_oauth_abcdefghijklmnopqrstuvwxyz0123456789"],
  ])("redacts %s", (_name, token) => {
    expect(ticketSafe(`Failed with ${token} in the header.`)).toBe("Failed with [redacted] in the header.");
  });

  test("redacts Bearer tokens and URL credentials", () => {
    expect(ticketSafe("Authorization: Bearer abc123.def-456_xyz")).toBe("Authorization: [redacted]");
    // (githubSafe's zero-width space after the @ is part of the result.)
    expect(ticketSafe("clone https://user:secret@github.com/o/r failed")).toBe("clone https://[redacted]@​github.com/o/r failed");
    expect(ticketSafe("clone https://x-access-token:ghs_abcdefghijklmnop@github.com/o/r failed")).toBe("clone https://[redacted]@​github.com/o/r failed");
  });

  test("neutralises @mentions and closing keywords", () => {
    expect(ticketSafe("ping @alice")).not.toContain("@alice");
    expect(ticketSafe("Fixes #12")).toBe("refs #12");
  });

  test("caps long text at 500 characters ending with an ellipsis, and leaves short text alone", () => {
    const long = ticketSafe("x".repeat(900));
    expect(long).toHaveLength(500);
    expect(long.endsWith("…")).toBe(true);
    expect(ticketSafe("Which page?")).toBe("Which page?");
  });

  test("the copy around sanitized text stays exact", () => {
    expect(needsYouUpdates("r1", 1, "Use @bob's token ghp_abcdefghijklmnopqrstuvwxyz?", "i1")[0]).toMatchObject({
      body: expect.stringMatching(/^Phil is waiting on you: .*\[redacted\].*\n\nAnswer in the factory: https:\/\/factory\.philagent\.dev\/items\/i1$/s),
    });
    const failed = buildFailedUpdates("r1", "boom sk-abcdefghijklmnopqrstuvwxyz", "i1", { status: "keep", label: false, comment: true });
    expect(failed.find((u) => u.kind === "comment")).toMatchObject({ body: "Phil's build failed: boom [redacted]\n\nDetails: https://factory.philagent.dev/items/i1" });
  });
});

describe("ticket events", () => {
  test("a build starting clears the PR and failed labels a former attempt left, moves the ticket to building and says so", () => {
    expect(buildStartedUpdates("r1")).toEqual([
      { key: "run:r1:start:unlabel:phil-pr", kind: "remove_label", label: "phil-pr" },
      { key: "run:r1:start:unlabel:phil-failed", kind: "remove_label", label: "phil-failed" },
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
    // The building label always goes (the build ended). The default: keep the status, add the label, comment.
    const unbuild = { key: "run:r1:failed:unlabel:phil-building", kind: "remove_label", label: "phil-building" };
    expect(buildFailedUpdates("r1", "Check failed", "item-9", { status: "keep", label: true, comment: true })).toEqual([
      unbuild,
      { key: "run:r1:failed:label", kind: "add_label", label: "phil-failed" },
      { key: "run:r1:failed:comment", kind: "comment", body: `Phil's build failed: Check failed\n\nDetails: ${url}` },
    ]);
    // Back to the previous status too.
    expect(buildFailedUpdates("r1", "Check failed", "item-9", { status: "previous", label: true, comment: true }).map((u) => u.key)).toEqual([
      "run:r1:failed:unlabel:phil-building",
      "run:r1:failed:status",
      "run:r1:failed:label",
      "run:r1:failed:comment",
    ]);
    expect(buildFailedUpdates("r1", "x", "item-9", { status: "previous", label: false, comment: false })).toEqual([
      unbuild,
      { key: "run:r1:failed:status", kind: "status", step: "previous" },
    ]);
    expect(buildFailedUpdates("r1", "x", "item-9", { status: "keep", label: false, comment: false })).toEqual([unbuild]);
  });

  test("a retry removes the failed label and says Retrying., keyed by the retry request", () => {
    expect(retryUpdates("item-9", "rq-1")).toEqual([
      { key: "item:item-9:retry:rq-1:unlabel", kind: "remove_label", label: "phil-failed" },
      { key: "item:item-9:retry:rq-1:comment", kind: "comment", body: "Retrying." },
    ]);
  });

  test("a revision's end is one comment, made fit for the ticket, keyed by the run; the status and labels stay", () => {
    expect(revisionEndedUpdates("item-9", "run-3", "Revision stopped.")).toEqual([
      { key: "item:item-9:revision-end:run-3:comment", kind: "comment", body: "Revision stopped." },
    ]);
    expect(revisionEndedUpdates("item-9", "run-3", "Revision failed: boom ghp_abcdefghijklmnopqrstuvwxyz, ask @bob")[0]).toMatchObject({
      body: expect.stringMatching(/^Revision failed: boom \[redacted\], ask @​bob$/),
    });
  });

  // Each "a" starts a candidate scheme; an unbounded scheme scanned to the end from each was quadratic.
  test("URL-credential redaction stays fast on a long run of scheme characters", { timeout: 2_000 }, () => {
    expect(ticketSafe("a.".repeat(40_000))).toHaveLength(500);
    expect(ticketSafe("git+ssh://user:secret@host/o/r")).toContain("git+ssh://[redacted]@");
  });
});
