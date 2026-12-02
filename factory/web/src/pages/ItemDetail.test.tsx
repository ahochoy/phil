import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { call, item, renderRoute, stubFetch } from "../test/utils";
import { ItemDetail } from "./ItemDetail";

describe("ItemDetail", () => {
  it("lists events and per-step cost", async () => {
    stubFetch({
      "GET /api/items/i1": {
        body: {
          item: item({ state: "waiting", openQuestions: ["Which provider?"], pathReasons: ["touches auth"], path: "high_risk" }),
          events: [
            { id: "e1", itemId: "i1", at: Date.parse("2026-12-02T10:00:00Z"), kind: "entered", detail: { source: "webhook" } },
            { id: "e2", itemId: "i1", at: Date.parse("2026-12-02T10:01:00Z"), kind: "questions_posted", detail: { count: 1 } },
          ],
          modelCalls: [
            call({ id: "m1", step: "triage", inputTokens: 100, outputTokens: 10, costUsd: 0.01 }),
            call({ id: "m2", step: "readiness", inputTokens: 200, outputTokens: 30, costUsd: 0.02 }),
            call({ id: "m3", step: "readiness", inputTokens: 300, outputTokens: 40, costUsd: 0.03 }),
          ],
        },
      },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");

    expect(await screen.findByText("Add dark mode")).toBeInTheDocument();
    expect(screen.getByText("Which provider?")).toBeInTheDocument();
    expect(screen.getByText("touches auth")).toBeInTheDocument();

    const events = screen.getByRole("list", { name: "Events" });
    const entries = within(events).getAllByRole("listitem");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toHaveTextContent("entered");
    expect(entries[0]).toHaveTextContent("webhook");
    expect(entries[1]).toHaveTextContent("questions_posted");

    const readiness = screen.getByRole("cell", { name: "readiness" }).closest("tr")!;
    expect(within(readiness).getByText("2")).toBeInTheDocument();
    expect(within(readiness).getByText("$0.0500")).toBeInTheDocument();
    const triage = screen.getByRole("cell", { name: "triage" }).closest("tr")!;
    expect(within(triage).getByText("$0.0100")).toBeInTheDocument();
    // Nothing to flag on this item.
    expect(screen.queryByText("needs attention")).not.toBeInTheDocument();
  });

  it.each([
    ["check_failed", "The last check failed. Say @phil recheck on the ticket to try again."],
    ["parked", "Checking failed too many times in a row. Say @phil recheck on the ticket to try again."],
  ] as const)("shows a needs-attention marker and why, for %s", async (needsAttention, why) => {
    stubFetch({
      "GET /api/items/i1": { body: { item: item({ state: "checking", needsAttention }), events: [], modelCalls: [] } },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");
    expect(await screen.findByText("needs attention")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(why);
  });
});
