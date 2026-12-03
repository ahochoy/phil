import { describe, expect, it } from "vitest";
import type { RunStatus } from "./api";
import { formatCost, formatDuration, isActiveRun, isLiveRun } from "./format";

describe("isLiveRun", () => {
  it.each([
    ["queued", true, true],
    ["running", true, true],
    ["needs_you", true, true],
    ["held", false, true],
    ["stopped", false, false],
    ["failed", false, false],
    ["pr_open", false, false],
  ] as const)("%s: active %s, live %s", (status: RunStatus, active, live) => {
    expect(isActiveRun(status)).toBe(active);
    expect(isLiveRun(status)).toBe(live);
  });
});

describe("formatDuration", () => {
  it.each([
    [0, "0 s"],
    [20_000, "20 s"],
    [59_999, "59 s"],
    [60_000, "1 min"],
    [14 * 60_000 + 59_000, "14 min"],
    [65 * 60_000, "1 h 5 min"],
    [2 * 3_600_000, "2 h"],
    [-5_000, "0 s"],
  ])("%d ms is %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });

  it("formatCost keeps its output", () => {
    expect(formatCost(0.0123)).toBe("$0.0123");
  });
});
