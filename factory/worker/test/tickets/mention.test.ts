import { describe, expect, test } from "vitest";
import { isMention } from "../../src/tickets/mention";

describe("isMention", () => {
  test.each([
    ["@phil please check", []],
    ["hey @Phil", []],
    ["@phil-factory[bot] status", ["phil-factory[bot]"]],
  ])("true for %j", (text, handles) => {
    expect(isMention(text, handles)).toBe(true);
  });

  test.each([
    ["email@phil.dev"],
    ["@philip"],
    ["see `@phil` in docs"],
    ["```\n@phil\n```"],
  ])("false for %j", (text) => {
    expect(isMention(text, [])).toBe(false);
  });

  test("another app's bot handle is not a mention", () => {
    expect(isMention("@other-app[bot] status", ["phil-factory[bot]"])).toBe(false);
  });
});
