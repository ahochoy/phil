import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { call, item, renderRoute, run, runEvent, stubFetch, type Stub } from "../test/utils";
import { ItemDetail } from "./ItemDetail";

const START = Date.parse("2026-12-02T10:00:00Z");
// 14 min after the run started, 20 s after its last activity.
const NOW = Date.parse("2026-12-02T10:14:00Z");

function useClock() {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

function detail(over: Record<string, unknown> = {}) {
  return { item: item({ state: "building" }), events: [], modelCalls: [], run: run(), feed: [], runs: [], ...over };
}

/** Answers each call in turn, then repeats the last. */
function sequence(...stubs: Stub[]) {
  let i = 0;
  return () => stubs[Math.min(i++, stubs.length - 1)];
}

describe("ItemDetail", () => {
  it("lists events and per-step cost", async () => {
    stubFetch({
      "GET /api/items/i1": {
        body: {
          ...detail({ run: null }),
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
    // Nothing to flag on this item, and no run to follow.
    expect(screen.queryByText("needs attention")).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Feed" })).not.toBeInTheDocument();
  });

  it.each([
    ["check_failed", "The last check failed. Say @phil recheck on the ticket to try again."],
    ["parked", "Checking failed too many times in a row. Say @phil recheck on the ticket to try again."],
  ] as const)("shows a needs-attention marker and why, for %s", async (needsAttention, why) => {
    stubFetch({
      "GET /api/items/i1": { body: detail({ item: item({ state: "checking", needsAttention }), run: null }) },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");
    expect(await screen.findByText("needs attention")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(why);
  });

  it("running item shows stages, status line and feed; polls and appends new lines", async () => {
    useClock();
    const fetchMock = stubFetch({
      "GET /api/items/i1": { body: detail({ feed: [runEvent(1, "branch phil/eng-1 created"), runEvent(2, "edited a.ts (+3 -1)")] }) },
      // The poll overlaps: line 2 comes again, with line 3 after it.
      "GET /api/items/i1?after=2": {
        body: detail({ run: run({ lastActivityAt: NOW + 1_000 }), feed: [runEvent(2, "edited a.ts (+3 -1)"), runEvent(3, "ran tests: 41 passed")] }),
      },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");

    const stages = await screen.findByRole("list", { name: "Stages" });
    const pills = within(stages).getAllByRole("listitem");
    expect(pills.map((p) => p.textContent)).toEqual(["✓ Triage", "✓ Ready", "✓ Plan", "Build", "Review", "PR"]);
    expect(pills[3]).toHaveAttribute("aria-current", "step");
    expect(screen.getByText("Running 14 min · last activity 20 s ago")).toBeInTheDocument();

    const feed = screen.getByRole("list", { name: "Feed" });
    expect(within(feed).getAllByRole("listitem")).toHaveLength(2);

    await act(() => vi.advanceTimersByTimeAsync(2_000));

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(["/api/items/i1", "/api/items/i1?after=2"]);
    const lines = within(screen.getByRole("list", { name: "Feed" })).getAllByRole("listitem");
    expect(lines.map((l) => l.textContent)).toEqual([
      expect.stringContaining("branch phil/eng-1 created"),
      expect.stringContaining("edited a.ts (+3 -1)"),
      expect.stringContaining("ran tests: 41 passed"),
    ]);
    // Durations move with each poll, not only when the page loads.
    expect(screen.getByText("Running 14 min · last activity 1 s ago")).toBeInTheDocument();
  });

  it("pauses polling while the tab is hidden", async () => {
    useClock();
    const fetchMock = stubFetch({ "GET /api/items/i1": { body: detail() } });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");
    await screen.findByRole("list", { name: "Stages" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    visibility.mockRestore();
  });

  it("loads once for a finished run and shows how it ended", async () => {
    useClock();
    const fetchMock = stubFetch({
      "GET /api/items/i1": {
        body: detail({
          item: item({ state: "pr_open" }),
          run: run({
            status: "pr_open",
            stage: "pr",
            endedAt: START + 14 * 60_000,
            spentUsd: 1.5,
            prNumber: 57,
            prUrl: "https://github.com/acme/app/pull/57",
            draft: true,
          }),
        }),
      },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");

    expect(await screen.findByText("Finished in 14 min · $1.5000")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: /PR #57/ });
    expect(link).toHaveAttribute("href", "https://github.com/acme/app/pull/57");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("Draft")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Nothing to steer once it is finished.
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Nudge" })).not.toBeInTheDocument();
  });

  it("links the PR only when it is on github.com, and renders agent text as text", async () => {
    stubFetch({
      "GET /api/items/i1": {
        body: detail({
          item: item({ state: "pr_open" }),
          run: run({ status: "pr_open", stage: "pr", endedAt: START + 60_000, prNumber: 9, prUrl: "javascript:alert(1)" }),
          feed: [runEvent(1, "<img src=x onerror=alert(1)>")],
        }),
      },
    });
    const { container } = renderRoute(<ItemDetail />, "/items/:id", "/items/i1");
    expect(await screen.findByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryByRole("link", { name: /PR/ })).not.toBeInTheDocument();
  });

  it("needs_you shows question and posts answer", async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch({
      "GET /api/items/i1": sequence(
        { body: detail({ run: run({ status: "needs_you", question: "Keep or remove the old login tests?", questionKind: "ask" }) }) },
        { body: detail() },
      ),
      "POST /api/items/i1/answer": sequence({ status: 409, body: { error: "The build is not waiting for an answer." } }, { body: { ok: true } }),
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");

    expect(await screen.findByText("Keep or remove the old login tests?")).toBeInTheDocument();
    await user.type(screen.getByRole("textbox", { name: "Your answer" }), "keep them");
    await user.click(screen.getByRole("button", { name: "Answer" }));

    // A refusal is shown next to the answer, and what was typed stays.
    expect(await screen.findByText("The build is not waiting for an answer.")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Your answer" })).toHaveValue("keep them");

    await user.click(screen.getByRole("button", { name: "Answer" }));
    await waitFor(() => expect(screen.queryByText("Keep or remove the old login tests?")).not.toBeInTheDocument());
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts.map(([url]) => String(url))).toEqual(["/api/items/i1/answer", "/api/items/i1/answer"]);
    expect(JSON.parse(String(posts[1][1]?.body))).toEqual({ text: "keep them" });
  });

  it("budget question shows raise budget input and posts usd", async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch({
      "GET /api/items/i1": sequence(
        { body: detail({ run: run({ status: "needs_you", question: "Budget reached ($5.00)", questionKind: "budget", spentUsd: 5, budgetUsd: 5 }) }) },
        { body: detail() },
      ),
      "POST /api/items/i1/budget": { body: { ok: true } },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");

    expect(await screen.findByText("Budget reached ($5.00)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Your answer" })).not.toBeInTheDocument();

    // Not above what is already spent: refused here, nothing sent.
    const amount = screen.getByRole("textbox", { name: "New budget (USD)" });
    await user.type(amount, "3");
    await user.click(screen.getByRole("button", { name: "Raise budget" }));
    expect(await screen.findByText(/above the \$5\.0000 spent/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);

    await user.clear(amount);
    await user.type(amount, "8");
    await user.click(screen.getByRole("button", { name: "Raise budget" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(String(post[0])).toBe("/api/items/i1/budget");
    expect(JSON.parse(String(post[1]?.body))).toEqual({ usd: 8 });
  });

  it("stuck shows banner", async () => {
    useClock();
    stubFetch({
      "GET /api/items/i1": { body: detail({ run: run({ lastActivityAt: NOW - 6 * 60_000 }) }) },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");

    expect(await screen.findByText("No activity for 6 min.")).toBeInTheDocument();
    // One Stop: the banner's own.
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
  });

  it("a running build that is quiet only briefly shows no stuck banner but can be stopped", async () => {
    useClock();
    stubFetch({ "GET /api/items/i1": { body: detail() } });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");
    await screen.findByRole("list", { name: "Stages" });
    expect(screen.queryByText(/No activity for/)).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
  });

  it("nudge posts text and clears box", async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch({
      "GET /api/items/i1": { body: detail() },
      "POST /api/items/i1/nudge": { body: { ok: true } },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");

    const box = await screen.findByRole("textbox", { name: "Nudge" });
    await user.type(box, "use the existing Redis client");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(box).toHaveValue(""));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(String(post[0])).toBe("/api/items/i1/nudge");
    expect(JSON.parse(String(post[1]?.body))).toEqual({ text: "use the existing Redis client" });
  });

  it("a nudge the server cannot reach keeps the text and shows the error", async () => {
    const user = userEvent.setup();
    stubFetch({
      "GET /api/items/i1": { body: detail() },
      "POST /api/items/i1/nudge": { status: 502, body: { error: "Couldn't reach the build. Try again." } },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");
    const box = await screen.findByRole("textbox", { name: "Nudge" });
    await user.type(box, "hello");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Couldn't reach the build. Try again.")).toBeInTheDocument();
    expect(box).toHaveValue("hello");
  });

  it("retry shown for failed item and sends note", async () => {
    useClock();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const fetchMock = stubFetch({
      "GET /api/items/i1": sequence(
        {
          body: detail({
            item: item({ state: "failed" }),
            run: run({ status: "failed", endedAt: START + 14 * 60_000, outcome: "The agent produced no changes." }),
            runs: [{ id: "r0", attempt: 1, status: "stopped", outcome: "Stopped by you.", spentUsd: 0.25, startedAt: START - 3_600_000, endedAt: START - 3_600_000 + 120_000 }],
          }),
        },
        { body: detail() },
      ),
      "POST /api/items/i1/retry": { body: { ok: true } },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");

    expect(await screen.findByText("Finished in 14 min · $1.5000")).toBeInTheDocument();
    expect(screen.getByText("The agent produced no changes.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start build" })).not.toBeInTheDocument();
    const earlier = screen.getByRole("list", { name: "Earlier attempts" });
    expect(within(earlier).getByText(/Stopped by you\./)).toBeInTheDocument();

    await user.type(screen.getByRole("textbox", { name: "Retry note (optional)" }), "mock the clock");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(String(post[0])).toBe("/api/items/i1/retry");
    expect(JSON.parse(String(post[1]?.body))).toEqual({ note: "mock the clock" });
  });

  it("Start build is offered for a ready item that is not queued, and posts start", async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch({
      "GET /api/items/i1": sequence(
        { body: detail({ item: item({ state: "ready", buildQueuedAt: null }), run: null }) },
        { body: detail({ item: item({ state: "ready", buildQueuedAt: 5 }), run: run({ status: "queued", stage: "setup", startedAt: null, lastActivityAt: null }) }) },
      ),
      "POST /api/items/i1/start": { body: { ok: true } },
    });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");

    await user.click(await screen.findByRole("button", { name: "Start build" }));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(String(post[0])).toBe("/api/items/i1/start");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Start build" })).not.toBeInTheDocument());
  });

  it("Start build is hidden once the item is queued", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ item: item({ state: "ready", buildQueuedAt: 5 }), run: null }) } });
    renderRoute(<ItemDetail />, "/items/:id", "/items/i1");
    await screen.findByText("Add dark mode");
    expect(screen.queryByRole("button", { name: "Start build" })).not.toBeInTheDocument();
  });
});
