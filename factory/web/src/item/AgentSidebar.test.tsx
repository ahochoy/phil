import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { call, item, renderRoute, run, runEvent, stubFetch, type Stub } from "../test/utils";
import { AgentSidebar } from "./AgentSidebar";

const START = Date.parse("2026-12-02T10:00:00Z");
// 14 min after the run started, 20 s after its last activity.
const NOW = Date.parse("2026-12-02T10:14:00Z");

function useClock() {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

function detail(over: Record<string, unknown> = {}) {
  return { item: item({ state: "building" }), events: [], modelCalls: [], run: run(), feed: [], runs: [], sync: { state: "in_sync", failed: [] }, ...over };
}

const STATUSES = {
  statuses: [
    { id: "s-backlog", name: "Backlog", type: "backlog" },
    { id: "s-canceled", name: "Canceled", type: "canceled" },
  ],
  defaultStatusId: "s-backlog",
};

/** Answers each call in turn, then repeats the last. */
function sequence(...stubs: Stub[]) {
  let i = 0;
  return () => stubs[Math.min(i++, stubs.length - 1)];
}

function renderSidebar(onClose = vi.fn(), repo?: string) {
  return renderRoute(<AgentSidebar itemId="i1" onClose={onClose} repo={repo} />, "/", "/");
}

const feedList = () => screen.getByRole("list", { name: "Activity feed" });
const planSteps = async () => within(await screen.findByRole("list", { name: "Plan" })).getAllByRole("listitem");
const openDetails = async (user = userEvent.setup()) => {
  const toggle = await screen.findByRole("button", { name: "Details" });
  if (toggle.getAttribute("aria-expanded") !== "true") await user.click(toggle);
};

describe("AgentSidebar", () => {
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
    renderSidebar();

    expect(await screen.findByRole("heading", { name: "Add dark mode" })).toBeInTheDocument();
    await openDetails();
    expect(screen.getByText("Which provider?")).toBeInTheDocument();
    expect(screen.getByText("touches auth")).toBeInTheDocument();
    expect(screen.getByText(/high risk/)).toBeInTheDocument();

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
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Activity feed" })).not.toBeInTheDocument();
  });

  it.each([
    ["check_failed", "The last check failed. Say @phil recheck on the ticket to try again."],
    ["parked", "Checking failed too many times in a row. Say @phil recheck on the ticket to try again."],
  ] as const)("shows a needs-attention marker and why, for %s", async (needsAttention, why) => {
    stubFetch({
      "GET /api/items/i1": { body: detail({ item: item({ state: "checking", needsAttention }), run: null }) },
    });
    renderSidebar();
    expect(await screen.findByRole("alert")).toHaveTextContent(why);
    expect(screen.getByText("Needs you")).toBeInTheDocument();
  });

  it("running item shows the plan, status line and feed; polls and appends new lines", async () => {
    useClock();
    const fetchMock = stubFetch({
      "GET /api/items/i1": { body: detail({ feed: [runEvent(1, "branch phil/eng-1 created"), runEvent(2, "edited a.ts (+3 -1)")] }) },
      // The poll overlaps: line 2 comes again, with line 3 after it.
      "GET /api/items/i1?after=2": {
        body: detail({ run: run({ lastActivityAt: NOW + 1_000 }), feed: [runEvent(2, "edited a.ts (+3 -1)"), runEvent(3, "ran tests: 41 passed")] }),
      },
    });
    renderSidebar();

    const steps = await planSteps();
    expect(steps.map((s) => s.textContent)).toEqual(["Setupdone", "Plandone", "Build", "Review", "PR"]);
    expect(steps[2]).toHaveAttribute("aria-current", "step");
    expect(screen.getByText("Running 14 min · last activity 20 s ago")).toBeInTheDocument();

    expect(within(feedList()).getAllByRole("listitem")).toHaveLength(2);

    await act(() => vi.advanceTimersByTimeAsync(2_000));

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(["/api/items/i1", "/api/items/i1?after=2"]);
    const lines = within(feedList()).getAllByRole("listitem");
    expect(lines.map((l) => l.textContent)).toEqual([
      expect.stringContaining("branch phil/eng-1 created"),
      expect.stringContaining("edited a.ts (+3 -1)"),
      expect.stringContaining("ran tests: 41 passed"),
    ]);
    // Durations move with each poll, not only when the sidebar loads.
    expect(screen.getByText("Running 14 min · last activity 1 s ago")).toBeInTheDocument();
  });

  it("pauses polling while the tab is hidden", async () => {
    useClock();
    const fetchMock = stubFetch({ "GET /api/items/i1": { body: detail() } });
    renderSidebar();
    await planSteps();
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
    renderSidebar();

    expect(await screen.findByText("Finished in 14 min · $1.5000")).toBeInTheDocument();
    const link = screen.getByRole("link", { name: /PR #57/ });
    expect(link).toHaveAttribute("href", "https://github.com/acme/app/pull/57");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("Draft")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Nothing to nudge once it is finished; an open PR can still be stopped.
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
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
    const { container } = renderSidebar();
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
    renderSidebar();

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
    renderSidebar();

    expect(await screen.findByText("Budget reached ($5.00)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Your answer" })).not.toBeInTheDocument();

    // Not above what is already spent: refused here, nothing sent.
    const amount = screen.getByRole("textbox", { name: "New budget (USD)" });
    await user.type(amount, "3");
    await user.click(screen.getByRole("button", { name: "Raise budget" }));
    expect(await screen.findByText("Enter an amount above the $5.00 spent so far.")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);

    await user.clear(amount);
    await user.type(amount, "8");
    await user.click(screen.getByRole("button", { name: "Raise budget" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(String(post[0])).toBe("/api/items/i1/budget");
    expect(JSON.parse(String(post[1]?.body))).toEqual({ usd: 8 });
  });

  it("a factory_budget pause shows the reason and Stop, with no raise or answer box", async () => {
    const user = userEvent.setup();
    const paused = "Paused: this week's budget ($5.00) is reached. It resets Monday 00:00, or raise the limit in Settings.";
    const fetchMock = stubFetch({
      "GET /api/items/i1": { body: detail({ run: run({ status: "needs_you", question: paused, questionKind: "factory_budget" }) }) },
      "GET /api/items/i1/ticket-statuses": { body: STATUSES },
      "POST /api/items/i1/stop": { body: { ok: true } },
    });
    renderSidebar();

    expect(await screen.findByText(paused)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings/budget");
    expect(screen.queryByRole("textbox", { name: "Your answer" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "New budget (USD)" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Raise budget" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Answer" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Waiting for you/)).not.toBeInTheDocument();
    // A nudge would only reach the agent once it builds again: no Nudge box while the budget pauses it.
    expect(screen.queryByRole("textbox", { name: "Nudge" })).not.toBeInTheDocument();

    // One Stop, and it works.
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await user.type(await screen.findByRole("textbox", { name: /Reason/ }), "Not now");
    await user.click(screen.getByRole("button", { name: "Stop work" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true));
    expect(String(fetchMock.mock.calls.find(([, init]) => init?.method === "POST")![0])).toBe("/api/items/i1/stop");
  });

  it("Stop opens the dialog with the status before Phil started selected, and stopping refreshes the item", async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch({
      "GET /api/items/i1": sequence({ body: detail() }, { body: detail({ item: item({ state: "stopped" }), run: run({ status: "stopped", endedAt: START + 60_000 }) }) }),
      "GET /api/items/i1/ticket-statuses": { body: STATUSES },
      "POST /api/items/i1/stop": { body: { ok: true } },
    });
    renderSidebar();

    await user.click(await screen.findByRole("button", { name: "Stop" }));
    expect(await screen.findByText("Stop work on ENG-1")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("combobox", { name: /Ticket status/ })).toHaveValue("Backlog"));
    await user.type(screen.getByRole("textbox", { name: /Reason/ }), "Wrong approach");
    await user.click(screen.getByRole("button", { name: "Stop work" }));

    await waitFor(() => expect(screen.queryByText("Stop work on ENG-1")).not.toBeInTheDocument());
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(post[1]?.body))).toEqual({ reason: "Wrong approach", statusId: "s-backlog", keepInQueue: false });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument());
    expect(screen.getByText("Stopped")).toBeInTheDocument();
  });

  it.each(["triaging", "checking", "waiting", "ready", "pr_open"] as const)("a %s item offers Stop", async (state) => {
    stubFetch({ "GET /api/items/i1": { body: detail({ item: item({ state }), run: state === "pr_open" ? run({ status: "pr_open" }) : null }) } });
    renderSidebar();
    expect(await screen.findByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("a merged item shows its state and no Stop or Retry", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ item: item({ state: "merged" }), run: run({ status: "pr_open", endedAt: START + 60_000 }) }) } });
    renderSidebar();
    expect(await screen.findByText("Done")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("pr_closed attention says the PR was closed without merging", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ item: item({ state: "pr_open", needsAttention: "pr_closed" }), run: run({ status: "pr_open" }) }) } });
    renderSidebar();
    expect(await screen.findByRole("alert")).toHaveTextContent("PR closed without merging. Retry or stop.");
  });

  it("a failed sync shows the chip, the errors and Retry sync, which posts the sync verb", async () => {
    const user = userEvent.setup();
    const failedSync = { state: "failed", failed: [{ id: "u1", kind: "pr_opened", lastError: "Linear said no", createdAt: START }] };
    const fetchMock = stubFetch({
      "GET /api/items/i1": sequence({ body: detail({ sync: failedSync }) }, { body: detail() }),
      "POST /api/items/i1/sync": { body: { ok: true } },
    });
    renderSidebar();

    expect(await screen.findByText("Ticket sync failed")).toBeInTheDocument();
    // Retry sync is a footer action, reachable without opening Details; the errors are in Details.
    const retry = screen.getByRole("button", { name: "Retry sync" });
    await openDetails(user);
    expect(within(screen.getByRole("list", { name: "Failed ticket updates" })).getByText(/Linear said no/)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Retry sync" })).toHaveLength(1);
    await user.click(retry);

    await waitFor(() => expect(screen.queryByText("Ticket sync failed")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Retry sync" })).not.toBeInTheDocument();
    expect(String(fetchMock.mock.calls.find(([, init]) => init?.method === "POST")![0])).toBe("/api/items/i1/sync");
  });

  it("a retrying sync shows a chip and no Retry sync", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ sync: { state: "retrying", failed: [] } }) } });
    renderSidebar();
    expect(await screen.findByText("Ticket sync retrying")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry sync" })).not.toBeInTheDocument();
    await openDetails();
    expect(screen.queryByRole("button", { name: "Retry sync" })).not.toBeInTheDocument();
  });

  it("a failed Retry sync shows the server's message beside the footer", async () => {
    const user = userEvent.setup();
    const failedSync = { state: "failed", failed: [{ id: "u1", kind: "pr_opened", lastError: "Linear said no", createdAt: START }] };
    stubFetch({
      "GET /api/items/i1": { body: detail({ sync: failedSync }) },
      "POST /api/items/i1/sync": { status: 409, body: { error: "Nothing to retry." } },
    });
    renderSidebar();
    await user.click(await screen.findByRole("button", { name: "Retry sync" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nothing to retry.");
  });

  it("a budget_wait item shows the waiting reason on the item, only while it is the latest event and the item hasn't started", async () => {
    const text = "Waiting for budget: this week's $5.00 limit is nearly used (resets Monday).";
    const wait = { id: "e2", itemId: "i1", at: 2, kind: "budget_wait", detail: { limit: "week", text } };
    const earlier = { id: "e1", itemId: "i1", at: 1, kind: "ready", detail: {} };
    const later = { id: "e3", itemId: "i1", at: 3, kind: "build_started", detail: {} };

    stubFetch({ "GET /api/items/i1": { body: detail({ item: item({ state: "ready", buildQueuedAt: 5 }), run: null, events: [earlier, wait] }) } });
    const first = renderSidebar();
    expect(await screen.findByText(text)).toBeInTheDocument();
    first.unmount();

    // Something happened after the wait.
    stubFetch({ "GET /api/items/i1": { body: detail({ item: item({ state: "ready", buildQueuedAt: 5 }), run: null, events: [wait, later] }) } });
    const second = renderSidebar();
    await screen.findByRole("heading", { name: "Add dark mode" });
    expect(screen.queryByText(text)).not.toBeInTheDocument();
    second.unmount();

    // A build that started since (no event says so) isn't waiting any more.
    stubFetch({ "GET /api/items/i1": { body: detail({ item: item({ state: "building" }), run: run({ status: "running" }), events: [wait] }) } });
    renderSidebar();
    await screen.findByRole("heading", { name: "Add dark mode" });
    expect(screen.queryByText(text)).not.toBeInTheDocument();
  });

  it("stuck shows banner", async () => {
    useClock();
    stubFetch({
      "GET /api/items/i1": { body: detail({ run: run({ lastActivityAt: NOW - 6 * 60_000 }) }) },
    });
    renderSidebar();

    expect(await screen.findByText("No activity for 6 min.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
  });

  it("a running build that is quiet only briefly shows no stuck banner but can be stopped", async () => {
    useClock();
    stubFetch({ "GET /api/items/i1": { body: detail() } });
    renderSidebar();
    await planSteps();
    expect(screen.queryByText(/No activity for/)).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
  });

  it("nudge posts text and clears box", async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch({
      "GET /api/items/i1": { body: detail() },
      "POST /api/items/i1/nudge": { body: { ok: true } },
    });
    renderSidebar();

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
    renderSidebar();
    const box = await screen.findByRole("textbox", { name: "Nudge" });
    await user.type(box, "hello");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Couldn't reach the build. Try again.")).toBeInTheDocument();
    expect(box).toHaveValue("hello");
  });

  it("a revision run shows as the revision of its PR, now and among earlier attempts", async () => {
    const user = useClock();
    stubFetch({
      "GET /api/items/i1": {
        body: detail({
          run: run({ id: "r3", attempt: 3, kind: "revision", prNumber: 7, prUrl: "https://github.com/acme/shop/pull/7" }),
          runs: [
            { id: "r1", attempt: 1, kind: "build", prNumber: 7, status: "pr_open", outcome: "PR opened", spentUsd: 1, startedAt: START - 7_200_000, endedAt: START - 7_000_000 },
            { id: "r2", attempt: 2, kind: "revision", prNumber: 7, status: "pr_open", outcome: "No changes were needed.", spentUsd: 0.5, startedAt: START - 3_600_000, endedAt: START - 3_500_000 },
          ],
        }),
      },
    });
    renderSidebar();

    expect(await screen.findByText("Revision of PR #7")).toBeInTheDocument();
    await openDetails(user);
    const earlier = within(screen.getByRole("list", { name: "Earlier attempts" })).getAllByRole("listitem");
    expect(earlier[0]).toHaveTextContent(/^Attempt 1 · pr_open/);
    expect(earlier[1]).toHaveTextContent(/^Revision of PR #7 · pr_open · No changes were needed\./);
  });

  it("a build run doesn't say revision", async () => {
    useClock();
    stubFetch({ "GET /api/items/i1": { body: detail({ run: run({ prNumber: 7, prUrl: "https://github.com/acme/shop/pull/7" }) }) } });
    renderSidebar();
    expect(await screen.findByRole("link", { name: "PR #7" })).toBeInTheDocument();
    expect(screen.queryByText(/Revision of/)).not.toBeInTheDocument();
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
    renderSidebar();

    expect(await screen.findByText("Finished in 14 min · $1.5000")).toBeInTheDocument();
    expect(screen.getByText("The agent produced no changes.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start build" })).not.toBeInTheDocument();
    await openDetails(user);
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
    renderSidebar();

    await user.click(await screen.findByRole("button", { name: "Start build" }));
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(String(post[0])).toBe("/api/items/i1/start");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Start build" })).not.toBeInTheDocument());
  });

  it("Retry is hidden after a retry is queued behind a busy slot, and no step of the old run shows", async () => {
    stubFetch({
      "GET /api/items/i1": {
        body: detail({ item: item({ state: "ready", buildQueuedAt: 5 }), run: run({ status: "failed", stage: "build", endedAt: START + 60_000 }) }),
      },
    });
    renderSidebar();
    const steps = await planSteps();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.getByText("Queued to build.")).toBeInTheDocument();
    for (const step of steps) {
      expect(step).not.toHaveAttribute("aria-current");
      expect(step).not.toHaveTextContent(/done|failed/);
    }
  });

  it("Retry is not offered for a dropped item, is for a budget pause, and a pr_open item says to close the PR first", async () => {
    stubFetch({
      "GET /api/items/i1": sequence({ body: detail({ item: item({ state: "dropped" }), run: run({ status: "stopped", endedAt: START + 60_000 }) }) }),
    });
    const first = renderSidebar();
    await planSteps();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    first.unmount();

    stubFetch({
      "GET /api/items/i1": {
        body: detail({ run: run({ status: "needs_you", question: "Budget reached ($5.00)", questionKind: "budget", spentUsd: 5 }) }),
      },
    });
    const second = renderSidebar();
    await screen.findByText("Budget reached ($5.00)");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    second.unmount();

    stubFetch({
      "GET /api/items/i1": {
        body: detail({ item: item({ state: "pr_open" }), run: run({ status: "pr_open", stage: "pr", endedAt: START + 60_000, prNumber: 4, prUrl: "https://github.com/acme/app/pull/4" }) }),
      },
    });
    renderSidebar();
    expect(await screen.findByText("Close the PR first, then retry")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("a response slower than the poll interval still updates the sidebar", async () => {
    useClock();
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      const n = calls;
      if (n > 1) await new Promise((resolve) => setTimeout(resolve, 3_000));
      const body = detail({ feed: [runEvent(n, `line ${n}`)] });
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderSidebar();
    await screen.findByText("line 1");

    // Ticks at 2 s and 4 s: the second finds the first still in flight and waits.
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText("line 2")).toBeInTheDocument();
  });

  it("a failed poll keeps its place in the feed and says it will retry", async () => {
    useClock();
    const fetchMock = stubFetch({
      "GET /api/items/i1": { body: detail({ feed: [runEvent(1, "one"), runEvent(2, "two")] }) },
      "GET /api/items/i1?after=2": sequence({ status: 500, body: { error: "boom" } }, { body: detail({ feed: [runEvent(3, "three")] }) }),
    });
    renderSidebar();
    await screen.findByText("two");

    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByText("Could not refresh. Trying again.")).toBeInTheDocument();
    expect(screen.getByText("two")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByText("three")).toBeInTheDocument();
    expect(screen.queryByText("Could not refresh. Trying again.")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(["/api/items/i1", "/api/items/i1?after=2", "/api/items/i1?after=2"]);
  });

  it("a request that never answers times out, says it could not refresh, and polling resumes", async () => {
    useClock();
    let calls = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return new Response(JSON.stringify(detail({ feed: [runEvent(1, "one")] })), { status: 200, headers: { "Content-Type": "application/json" } });
      // The server never answers; only the request's own timeout ends it.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderSidebar();
    await screen.findByText("one");

    await act(() => vi.advanceTimersByTimeAsync(2_100)); // the tick that hangs
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("Could not refresh. Trying again.")).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(screen.getByText("Could not refresh. Trying again.")).toBeInTheDocument();
    const before = fetchMock.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(2_100));
    expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
  });

  it("a late failure from an older request does not mark the sidebar as failed to refresh", async () => {
    useClock();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    let gets = 0;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return json({ ok: true });
      gets += 1;
      if (gets === 2) {
        // The poll that fails, but only after the nudge's reload has already succeeded.
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        throw new TypeError("network down");
      }
      return json(detail());
    });
    vi.stubGlobal("fetch", fetchMock);
    renderSidebar();
    const box = await screen.findByRole("textbox", { name: "Nudge" });

    await act(() => vi.advanceTimersByTimeAsync(2_100)); // the slow poll starts
    await user.type(box, "hi");
    await user.click(screen.getByRole("button", { name: "Send" })); // posts, then reloads at once
    await act(() => vi.advanceTimersByTimeAsync(3_500)); // the poll's failure arrives
    expect(gets).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText("Could not refresh. Trying again.")).not.toBeInTheDocument();
  });

  it("a new attempt starts a new feed", async () => {
    useClock();
    stubFetch({
      "GET /api/items/i1": { body: detail({ feed: [runEvent(1, "old one"), runEvent(2, "old two")] }) },
      "GET /api/items/i1?after=2": {
        body: detail({ run: run({ id: "r2", attempt: 2 }), feed: [runEvent(3, "fresh", { runId: "r2" })], runs: [] }),
      },
    });
    renderSidebar();
    await screen.findByText("old two");
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    const lines = within(feedList()).getAllByRole("listitem");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toHaveTextContent("fresh");
  });

  it("stops polling when the sidebar closes", async () => {
    useClock();
    const fetchMock = stubFetch({ "GET /api/items/i1": { body: detail() } });
    const { unmount } = renderSidebar();
    await planSteps();
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a held run is polled every 10 s so the sidebar notices the project resuming", async () => {
    useClock();
    const fetchMock = stubFetch({
      "GET /api/items/i1": { body: detail({ run: run({ status: "held", startedAt: null, lastActivityAt: null }) }) },
    });
    renderSidebar();
    await screen.findByText("Held while the project is paused");
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["failed", "failed"],
    ["stopped", "stopped"],
  ] as const)("the step a %s run ended in is marked, not shown as current", async (status, word) => {
    stubFetch({
      "GET /api/items/i1": { body: detail({ item: item({ state: status }), run: run({ status, stage: "review", endedAt: START + 60_000 }) }) },
    });
    renderSidebar();
    const steps = await planSteps();
    expect(steps[3]).toHaveTextContent("Review");
    expect(steps[3]).toHaveTextContent("✕");
    expect(within(steps[3]).getByText(word)).toBeInTheDocument();
    expect(steps[3]).not.toHaveAttribute("aria-current");
    expect(within(steps[2]).getByText("done")).toBeInTheDocument();
  });

  it("a held run that had started can still be stopped and nudged", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ run: run({ status: "held" }) }) } });
    renderSidebar();
    await screen.findByText("Held while the project is paused");
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Nudge" })).toBeInTheDocument();
  });

  it("a held run that never started can be stopped, not nudged", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ run: run({ status: "held", startedAt: null, lastActivityAt: null }) }) } });
    renderSidebar();
    await screen.findByText("Held while the project is paused");
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Nudge" })).not.toBeInTheDocument();
  });

  it("no nudge box for a run that is queued and has not started", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ run: run({ status: "queued", stage: "setup", startedAt: null, lastActivityAt: null }) }) } });
    renderSidebar();
    await screen.findByText("Queued");
    expect(screen.queryByRole("textbox", { name: "Nudge" })).not.toBeInTheDocument();
  });

  it("keeps the last 2,000 feed lines and says older ones are hidden", async () => {
    useClock();
    const page = (from: number) => Array.from({ length: 500 }, (_, i) => runEvent(from + i, `line ${from + i}`));
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const after = Number(new URL(String(input), "http://x").searchParams.get("after") ?? 0);
      return new Response(JSON.stringify(detail({ feed: page(after + 1) })), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderSidebar();
    await screen.findByText("line 500");
    expect(screen.queryByText("Older lines hidden")).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(8_100)); // four more pages: 2,500 lines
    const lines = within(feedList()).getAllByRole("listitem");
    expect(lines).toHaveLength(2_000);
    expect(lines[0]).toHaveTextContent("line 501");
    expect(lines.at(-1)).toHaveTextContent("line 2500");
    expect(screen.getByText("Older lines hidden")).toBeInTheDocument();
  });

  it("Start build is hidden once the item is queued", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ item: item({ state: "ready", buildQueuedAt: 5 }), run: null }) } });
    renderSidebar();
    await screen.findByRole("heading", { name: "Add dark mode" });
    expect(screen.queryByRole("button", { name: "Start build" })).not.toBeInTheDocument();
  });

  // New with the sidebar.

  it("the plan bar marks done steps and the current one", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ run: run({ stage: "review" }) }) } });
    renderSidebar();
    const steps = await planSteps();
    expect(steps).toHaveLength(5);
    for (const [i, name] of ["Setup", "Plan", "Build", "Review", "PR"].entries()) expect(steps[i]).toHaveTextContent(name);
    for (const done of steps.slice(0, 3)) {
      expect(within(done).getByText("done")).toBeInTheDocument();
      expect(done).not.toHaveAttribute("aria-current");
    }
    expect(steps[3]).toHaveAttribute("aria-current", "step");
    expect(within(steps[3]).queryByText("done")).not.toBeInTheDocument();
    expect(steps[4]).not.toHaveAttribute("aria-current");
    expect(within(steps[4]).queryByText("done")).not.toBeInTheDocument();
  });

  it("the tiles show agent, running time and cost; there is no changes tile", async () => {
    useClock();
    stubFetch({ "GET /api/items/i1": { body: detail() } });
    renderSidebar();
    const tiles = within(await screen.findByRole("group", { name: "Run" }));
    expect(tiles.getByText("Agent")).toBeInTheDocument();
    expect(tiles.getByText("Pi")).toBeInTheDocument();
    expect(tiles.getByText("Running")).toBeInTheDocument();
    expect(tiles.getByText("14:00")).toBeInTheDocument();
    expect(tiles.getByText("Cost")).toBeInTheDocument();
    expect(tiles.getByText("$1.50 of $5.00")).toBeInTheDocument();
    expect(screen.queryByText(/changes/i)).not.toBeInTheDocument();
  });

  it("feed lines carry their kind, and the newest line of an active run is labelled now", async () => {
    stubFetch({
      "GET /api/items/i1": {
        body: detail({
          feed: [
            runEvent(1, "Stage: Build", { kind: "phil" }),
            runEvent(2, "Reading the ticket", { kind: "agent" }),
            runEvent(3, "Tests failed", { kind: "error" }),
            runEvent(4, "Use the Redis client", { kind: "user" }),
            runEvent(5, "Moved the ticket to In Progress", { kind: "ticket" }),
          ],
        }),
      },
    });
    renderSidebar();
    await screen.findByText("Stage: Build");
    const lines = within(feedList()).getAllByRole("listitem");
    expect(lines[0]).toHaveTextContent("φ");
    expect(lines[1]).toHaveTextContent("◇");
    expect(lines[2]).toHaveTextContent("▲");
    expect(lines[3]).toHaveTextContent("you");
    expect(lines[4]).toHaveTextContent("#");
    expect(within(lines[4]).getByText("now")).toBeInTheDocument();
    for (const line of lines.slice(0, 4)) expect(within(line).queryByText("now")).not.toBeInTheDocument();
  });

  it("the newest line of a finished run is not labelled now", async () => {
    stubFetch({
      "GET /api/items/i1": {
        body: detail({ item: item({ state: "failed" }), run: run({ status: "failed", endedAt: START + 60_000 }), feed: [runEvent(1, "gave up", { kind: "error" })] }),
      },
    });
    renderSidebar();
    await screen.findByText("gave up");
    expect(within(feedList()).queryByText("now")).not.toBeInTheDocument();
  });

  it("Details are collapsed until opened", async () => {
    const user = userEvent.setup();
    stubFetch({ "GET /api/items/i1": { body: detail({ modelCalls: [call({ step: "build", costUsd: 0.5 })] }) } });
    renderSidebar();
    const toggle = await screen.findByRole("button", { name: "Details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("cell", { name: "build" })).toBeInTheDocument();
    await user.click(toggle);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("there is no Pause", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail() } });
    renderSidebar();
    await planSteps();
    expect(screen.queryByRole("button", { name: /Pause/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Files/ })).not.toBeInTheDocument();
  });

  it("the header shows the status, links the ticket and a pushed branch, and closes", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    stubFetch({ "GET /api/items/i1": { body: detail({ run: run({ branchPushed: true }) }) } });
    renderSidebar(onClose, "acme/app");
    expect(await screen.findByText("In progress")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Linear" })).toHaveAttribute("href", "https://linear.app/acme/issue/ENG-1");
    expect(screen.getByRole("link", { name: "Branch" })).toHaveAttribute("href", "https://github.com/acme/app/tree/phil/eng-1");
    await user.click(screen.getByRole("button", { name: "Close agent detail" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("no branch link before the branch is pushed", async () => {
    stubFetch({ "GET /api/items/i1": { body: detail({ run: run({ branchPushed: false }) }) } });
    renderSidebar(vi.fn(), "acme/app");
    await planSteps();
    expect(screen.queryByRole("link", { name: "Branch" })).not.toBeInTheDocument();
  });

  it("an item that can't be loaded says why", async () => {
    stubFetch({ "GET /api/items/i1": { status: 404, body: { error: "not found" } } });
    renderSidebar();
    expect(await screen.findByRole("alert")).toHaveTextContent("not found");
  });
});
