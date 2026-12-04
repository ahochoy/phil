import { act, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { item, renderRoute, runSummary, stubFetch } from "../test/utils";
import { Queue } from "./Queue";

describe("Queue", () => {
  it("a budget_wait item shows the waiting reason in the queue, and a factory_budget pause its paused reason", async () => {
    const waiting = "Waiting for budget: this week's $5.00 limit is nearly used (resets Monday).";
    const paused = "Paused: this week's budget ($5.00) is reached. It resets Monday 00:00, or raise the limit in Settings.";
    stubFetch({
      "GET /api/projects/p1/items": {
        body: {
          items: [
            { ...item({ id: "i1", title: "Waits", state: "ready" }), run: null, budgetReason: waiting },
            { ...item({ id: "i2", title: "Paused build", state: "building" }), run: runSummary({ status: "needs_you", needsYou: true }), budgetReason: paused },
            { ...item({ id: "i3", title: "Free", state: "ready" }), run: null, budgetReason: null },
          ],
        },
      },
    });
    renderRoute(<Queue projectId="p1" />, "/");

    expect(within((await screen.findByText("Waits")).closest("tr")!).getByText(waiting)).toBeInTheDocument();
    expect(within(screen.getByText("Paused build").closest("tr")!).getByText(paused)).toBeInTheDocument();
    const free = screen.getByText("Free").closest("tr")!;
    expect(within(free).queryByText(/budget/i)).not.toBeInTheDocument();
  });

  it("shows each item's ticket key link, state, path, open questions when waiting, and cost", async () => {
    stubFetch({
      "GET /api/projects/p1/items": {
        body: {
          items: [
            item({ id: "i1", externalKey: "ENG-1", title: "Add dark mode", state: "checking", path: "quick" }),
            item({
              id: "i2",
              externalKey: "#7",
              externalUrl: "https://github.com/acme/app/issues/7",
              title: "Fix login",
              state: "waiting",
              path: "high_risk",
              openQuestions: ["Which provider?", "Is SSO in scope?"],
              costUsd: 0.5,
            }),
          ],
        },
      },
    });
    renderRoute(<Queue projectId="p1" />, "/");

    const first = (await screen.findByText("Add dark mode")).closest("tr")!;
    const link = within(first).getByRole("link", { name: "ENG-1" });
    expect(link).toHaveAttribute("href", "https://linear.app/acme/issue/ENG-1");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(within(first).getByText("checking")).toBeInTheDocument();
    expect(within(first).getByText("quick")).toBeInTheDocument();
    expect(within(first).getByText("$0.0123")).toBeInTheDocument();
    expect(within(first).queryByText(/Which provider/)).not.toBeInTheDocument();

    const second = screen.getByText("Fix login").closest("tr")!;
    expect(within(second).getByRole("link", { name: "#7" })).toHaveAttribute("href", "https://github.com/acme/app/issues/7");
    expect(within(second).getByText("waiting")).toBeInTheDocument();
    expect(within(second).getByText("high risk")).toBeInTheDocument();
    expect(within(second).getByText("Which provider?")).toBeInTheDocument();
    expect(within(second).getByText("Is SSO in scope?")).toBeInTheDocument();
    expect(within(second).getByText("$0.5000")).toBeInTheDocument();
  });

  it("marks items that need attention, and only those", async () => {
    stubFetch({
      "GET /api/projects/p1/items": {
        body: {
          items: [
            item({ id: "i1", title: "Judged badly", needsAttention: "check_failed" }),
            item({ id: "i2", title: "Kept failing", needsAttention: "parked" }),
            item({ id: "i3", title: "Fine", needsAttention: null }),
          ],
        },
      },
    });
    renderRoute(<Queue projectId="p1" />, "/");

    const failed = (await screen.findByText("Judged badly")).closest("tr")!;
    expect(within(failed).getByTitle("The last check failed. Say @phil recheck on the ticket to try again.")).toHaveTextContent("needs attention");
    const parked = screen.getByText("Kept failing").closest("tr")!;
    expect(within(parked).getByTitle("Checking failed too many times in a row. Say @phil recheck on the ticket to try again.")).toHaveTextContent(
      "needs attention",
    );
    const fine = screen.getByText("Fine").closest("tr")!;
    expect(within(fine).queryByText("needs attention")).not.toBeInTheDocument();
  });

  it("queue shows Needs you and Stuck? badges and finished duration/cost", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // 14 min after the runs started, 20 s after their last activity.
    vi.setSystemTime(Date.parse("2026-12-02T10:14:00Z"));
    const started = Date.parse("2026-12-02T10:00:00Z");
    stubFetch({
      "GET /api/projects/p1/items": {
        body: {
          items: [
            { ...item({ id: "i1", title: "Asks a question", state: "building" }), run: runSummary({ status: "needs_you", needsYou: true }) },
            { ...item({ id: "i2", title: "Goes quiet", state: "building" }), run: runSummary({ stage: "review", stuck: true, lastActivityAt: started + 60_000 }) },
            {
              ...item({ id: "i3", title: "Opened a PR", state: "pr_open" }),
              run: runSummary({ status: "pr_open", stage: "pr", endedAt: started + 9 * 60_000, spentUsd: 0.42, prUrl: "https://github.com/acme/app/pull/3" }),
            },
            { ...item({ id: "i4", title: "Fell over", state: "failed" }), run: runSummary({ status: "failed", endedAt: started + 3 * 60_000, spentUsd: 0.1, outcome: "The agent produced no changes." }) },
            { ...item({ id: "i6", title: "Waits its turn", state: "ready" }), run: runSummary({ status: "queued", startedAt: null, lastActivityAt: null }) },
            { ...item({ id: "i7", title: "Paused project", state: "building" }), run: runSummary({ status: "held", startedAt: null, lastActivityAt: null }) },
            { ...item({ id: "i5", title: "Never built", state: "checking" }), run: null },
          ],
        },
      },
    });
    renderRoute(<Queue projectId="p1" />, "/");

    const asks = (await screen.findByText("Asks a question")).closest("tr")!;
    expect(within(asks).getByText("Needs you")).toBeInTheDocument();
    expect(within(asks).queryByText("Stuck?")).not.toBeInTheDocument();
    expect(asks).toHaveTextContent("Build · 14 min · active 20 s ago");

    const quiet = screen.getByText("Goes quiet").closest("tr")!;
    expect(within(quiet).getByText("Stuck?")).toBeInTheDocument();
    expect(within(quiet).queryByText("Needs you")).not.toBeInTheDocument();
    expect(quiet).toHaveTextContent("Review · 14 min · active 13 min ago");

    const opened = screen.getByText("Opened a PR").closest("tr")!;
    expect(opened).toHaveTextContent("PR opened");
    expect(opened).toHaveTextContent("took 9 min · $0.4200");
    expect(within(opened).queryByText("Needs you")).not.toBeInTheDocument();

    const failed = screen.getByText("Fell over").closest("tr")!;
    expect(failed).toHaveTextContent("The agent produced no changes. · took 3 min · $0.1000");

    expect(screen.getByText("Waits its turn").closest("tr")).toHaveTextContent("Queued");
    expect(screen.getByText("Paused project").closest("tr")).toHaveTextContent("Held");

    const never = screen.getByText("Never built").closest("tr")!;
    expect(never).not.toHaveTextContent("took");
    expect(never).not.toHaveTextContent("active");

    // The durations move with the next poll.
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(screen.getByText("Asks a question").closest("tr")).toHaveTextContent("Build · 14 min · active 30 s ago");
  });

  it("does not turn an unsafe ticket URL into a link", async () => {
    stubFetch({
      "GET /api/projects/p1/items": {
        body: { items: [item({ externalKey: "ENG-9", externalUrl: "javascript:alert(1)", title: "Odd one" })] },
      },
    });
    renderRoute(<Queue projectId="p1" />, "/");
    const row = (await screen.findByText("Odd one")).closest("tr")!;
    expect(within(row).queryByRole("link", { name: "ENG-9" })).not.toBeInTheDocument();
    expect(within(row).getByText("ENG-9")).toBeInTheDocument();
  });

  it("the queue shows Ticket sync failed and retrying badges, and merged items", async () => {
    stubFetch({
      "GET /api/projects/p1/items": {
        body: {
          items: [
            { ...item({ id: "i1", title: "Failed sync", state: "pr_open" }), run: null, syncState: "failed" },
            { ...item({ id: "i2", title: "Retrying sync", state: "building" }), run: null, syncState: "retrying" },
            { ...item({ id: "i3", title: "Done", state: "merged" }), run: null, syncState: "in_sync" },
          ],
        },
      },
    });
    renderRoute(<Queue projectId="p1" />, "/");

    const failed = (await screen.findByText("Failed sync")).closest("tr")!;
    expect(within(failed).getByText("Ticket sync failed")).toBeInTheDocument();
    const retrying = screen.getByText("Retrying sync").closest("tr")!;
    expect(within(retrying).getByText("Ticket sync retrying")).toBeInTheDocument();
    const merged = screen.getByText("Done").closest("tr")!;
    expect(within(merged).getByText("merged")).toBeInTheDocument();
    expect(within(merged).queryByText(/Ticket sync/)).not.toBeInTheDocument();
  });

  it("renders ticket text as text, never as HTML", async () => {
    stubFetch({
      "GET /api/projects/p1/items": { body: { items: [item({ title: "<img src=x onerror=alert(1)>" })] } },
    });
    const { container } = renderRoute(<Queue projectId="p1" />, "/");
    expect(await screen.findByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
  });

  it("polls every 10 seconds while visible and pauses while hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = stubFetch({ "GET /api/projects/p1/items": { body: { items: [] } } });
    renderRoute(<Queue projectId="p1" />, "/");
    await screen.findByText(/no items/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    visibility.mockRestore();
  });
});
