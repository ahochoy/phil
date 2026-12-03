import { describe, expect, it } from "vitest";
import { parsePiLog, settledFeed } from "../../src/run/pi-log";
import okEdit from "../fixtures/pi/ok-edit.jsonl?raw";
import allErrors from "../fixtures/pi/all-errors.jsonl?raw";
import garbage from "../fixtures/pi/garbage.jsonl?raw";

describe("settledFeed", () => {
  const lines = okEdit.split("\n").filter((l) => l.trim() !== "");
  const upTo = (n: number) => `${lines.slice(0, n).join("\n")}\n`;

  it("reads complete lines only, and stops before a bash call without its result", () => {
    // Through the edit, then the bash start, then half of the bash end.
    const chunk = `${upTo(12)}${lines[12].slice(0, 20)}`;
    const { feed, consumed } = settledFeed(chunk);
    expect(feed).toEqual(["Edited src/a.ts"]);
    expect(consumed).toBe(upTo(11).length);
    // The rest, read again later from where it stopped, gives the bash line with its exit code.
    expect(settledFeed(okEdit.slice(consumed)).feed).toEqual(["Ran npm test (exit 1)"]);
  });

  it("holds back for at most 64 open bash calls; later ones don't hold the feed", () => {
    const start = (i: number) => JSON.stringify({ type: "tool_execution_start", toolCallId: `c${i}`, toolName: "bash", args: { command: `echo ${i}` } });
    const chunk = `${Array.from({ length: 70 }, (_, i) => start(i)).join("\n")}\n`;
    // The first call is open: everything waits for it.
    expect(settledFeed(chunk).consumed).toBe(0);
    // Only the first 64 hold anything: with those 64 ended, the rest isn't held back.
    const ends = Array.from({ length: 64 }, (_, i) => JSON.stringify({ type: "tool_execution_end", toolCallId: `c${i}`, result: {} })).join("\n");
    expect(settledFeed(`${chunk}${ends}\n`).consumed).toBe(`${chunk}${ends}\n`.length);
  });

  it("with holdOpen false, an open call holds nothing back", () => {
    const chunk = `${upTo(12)}`;
    expect(settledFeed(chunk, { holdOpen: false })).toEqual({ feed: ["Edited src/a.ts", "Ran npm test"], consumed: chunk.length });
  });

  it("a whole log is consumed whole", () => {
    expect(settledFeed(okEdit)).toEqual({ feed: ["Edited src/a.ts", "Ran npm test (exit 1)"], consumed: okEdit.lastIndexOf("\n") + 1 });
  });
});

describe("parsePiLog", () => {
  it("ok-edit gives ok, feed lines and summed usage", () => {
    const round = parsePiLog(okEdit);
    expect(round.ok).toBe(true);
    expect(round.error).toBeNull();
    expect(round.sessionId).toBe("sess-ok-1");
    expect(round.feed).toEqual(["Edited src/a.ts", "Ran npm test (exit 1)"]);
    expect(round.usage.input).toBe(450);
    expect(round.usage.output).toBe(75);
    expect(round.usage.cacheRead).toBe(150);
    expect(round.usage.cacheWrite).toBe(50);
    expect(round.usage.costUsd).toBeCloseTo(0.04, 10);
    expect(round.finalText).toBe("Fixed the bug; one unrelated test still fails.");
  });

  it("all-errors is not ok", () => {
    const round = parsePiLog(allErrors);
    expect(round.ok).toBe(false);
    expect(round.error).toBe("401 Unauthorized");
    expect(round.sessionId).toBe("sess-err-1");
    expect(round.feed).toEqual(["Agent error: 401 Unauthorized", "Agent error: 401 Unauthorized"]);
    expect(round.finalText).toBe("");
    expect(round.usage.costUsd).toBe(0);
  });

  it("garbage lines are skipped", () => {
    const valid = garbage
      .split("\n")
      .filter((line) => {
        try {
          const value: unknown = JSON.parse(line);
          return typeof value === "object" && value !== null && !Array.isArray(value);
        } catch {
          return false;
        }
      })
      .join("\n");
    const round = parsePiLog(garbage);
    expect(round).toEqual(parsePiLog(valid));
    expect(round.ok).toBe(true);
    expect(round.feed).toEqual(["Edited src/a.ts", "Ran npm test"]);
    expect(round.finalText).toBe("Done.");
  });

  it("truncates the bash command to 80 characters and omits reads", () => {
    const command = "x".repeat(100);
    const log = [
      JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command } }),
      JSON.stringify({ type: "tool_execution_start", toolCallId: "c2", toolName: "grep", args: { pattern: "a" } }),
      JSON.stringify({ type: "tool_execution_start", toolCallId: "c3", toolName: "write", args: { path: "b.md", content: "" } }),
    ].join("\n");
    expect(parsePiLog(log).feed).toEqual([`Ran ${"x".repeat(80)}`, "Edited b.md"]);
  });

  it("an empty log is not ok", () => {
    const round = parsePiLog("");
    expect(round.ok).toBe(false);
    expect(round.error).toBe("Pi wrote no assistant message");
  });

  const assistant = (stopReason: string, extra: Record<string, unknown> = {}, text = "") =>
    JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason, ...extra },
    });

  it("success then final error is not ok, keeps earlier finalText", () => {
    const round = parsePiLog(
      [assistant("stop", {}, "Did the work."), assistant("error", { errorMessage: "529 overloaded" })].join("\n"),
    );
    expect(round.ok).toBe(false);
    expect(round.error).toBe("529 overloaded");
    expect(round.finalText).toBe("Did the work.");
    expect(round.feed).toEqual(["Agent error: 529 overloaded"]);
  });

  it("final aborted is not ok with Agent stopped: aborted", () => {
    const round = parsePiLog([assistant("stop", {}, "Partial."), assistant("aborted")].join("\n"));
    expect(round.ok).toBe(false);
    expect(round.error).toBe("Agent stopped: aborted");
    expect(round.finalText).toBe("Partial.");
  });

  it("multi-line command collapses to one line", () => {
    const command = "echo a\n  echo   b\r\n\techo c";
    const log = JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command } });
    expect(parsePiLog(log).feed).toEqual(["Ran echo a echo b echo c"]);
  });
});
