import { MantineProvider } from "@mantine/core";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useParams } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { ItemDetailResponse, QueueItem, Run, RunEvent } from "../api";
import { attentionReason } from "../format";
import { ProjectBoardPage } from "../pages/ProjectBoardPage";
import { ProjectLayout } from "../pages/ProjectLayout";
import { AppShell } from "../shell/AppShell";
import { item, project, run, runEvent, runSummary, spendResponse, stubFetch, type Stub } from "../test/utils";
import { theme } from "../theme";

function ItemProbe() {
  const { id } = useParams();
  return <h1>Item page {id}</h1>;
}

type Routes = Record<string, Stub | (() => Stub)>;

/** The board as the app routes it: the project layout around the board page, and the item route beside it. Resolves once the board shows. */
async function renderBoard(routes: Routes, { shell = false } = {}) {
  const fetchMock = stubFetch({ "GET /api/projects": { body: { projects: [project] } }, ...routes });
  const tree = (
    <Routes>
      <Route path="/projects/:id" element={<ProjectLayout />}>
        <Route index element={<ProjectBoardPage />} />
      </Route>
      <Route path="/projects/:projectId/items/:id" element={<ItemProbe />} />
    </Routes>
  );
  render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter initialEntries={["/projects/p1"]}>{shell ? <AppShell>{tree}</AppShell> : tree}</MemoryRouter>
    </MantineProvider>,
  );
  await screen.findByRole("group", { name: "Columns" });
  return fetchMock;
}

function queued(over: Partial<QueueItem>): QueueItem {
  return { ...item(over), run: null, budgetReason: null, syncState: "in_sync", ...over };
}
const itemsRoute = (items: QueueItem[]): Routes => ({ "GET /api/projects/p1/items": { body: { items } } });

function detail(feed: RunEvent[], runOver: Partial<Run> | null = {}): ItemDetailResponse {
  return {
    item: item({}),
    events: [],
    modelCalls: [],
    run: runOver === null ? null : run(runOver),
    feed,
    runs: [],
    sync: { state: "in_sync", failed: [] },
  };
}

const column = (name: string) => within(screen.getByRole("region", { name }));
const card = (title: string) => screen.getByText(title).closest("article")!;

describe("Board", () => {
  it("items land in their columns", async () => {
    await renderBoard({
      ...itemsRoute([
        queued({ id: "i1", title: "Triaging one", state: "triaging" }),
        queued({ id: "i2", title: "Queued one", state: "ready", buildQueuedAt: 1 }),
        queued({ id: "i3", title: "Building one", state: "building", run: runSummary() }),
        queued({ id: "i4", title: "Waiting one", state: "waiting", openQuestions: ["Which provider?"] }),
        queued({
          id: "i5",
          title: "Review one",
          state: "pr_open",
          run: runSummary({ status: "pr_open", stage: "pr", prUrl: "https://github.com/acme/app/pull/48" }),
        }),
        queued({
          id: "i6",
          title: "Merged one",
          state: "merged",
          mergedAt: Date.now() - 3_600_000,
          run: runSummary({ status: "pr_open", prUrl: "https://github.com/acme/app/pull/46" }),
        }),
        queued({ id: "i7", title: "Stopped one", state: "stopped" }),
      ]),
      "GET /api/items/i3": { body: detail([]) },
    });

    expect(await column("Incoming").findByText("Triaging one")).toBeInTheDocument();
    expect(column("Next up").getByText("Queued one")).toBeInTheDocument();
    expect(column("In progress").getByText("Building one")).toBeInTheDocument();
    expect(column("Needs you").getByText("Waiting one")).toBeInTheDocument();
    expect(column("In review").getByText("Review one")).toBeInTheDocument();
    expect(column("In review").getByRole("link", { name: "PR #48" })).toHaveAttribute("href", "https://github.com/acme/app/pull/48");
    expect(column("Done").getByText("Merged one")).toBeInTheDocument();
    expect(column("Done").getByText("#46")).toBeInTheDocument();
    expect(column("Done").getByRole("link", { name: "See all in History" })).toHaveAttribute("href", "/projects/p1/history");
    expect(screen.queryByText("Stopped one")).not.toBeInTheDocument();
  });

  it("Queue starts a ready item and it moves to Next up after reload", async () => {
    const ready = queued({ id: "i1", title: "Ready one", state: "ready" });
    let started = false;
    const fetchMock = await renderBoard({
      "GET /api/projects/p1/items": () => ({ body: { items: [started ? { ...ready, buildQueuedAt: 5 } : ready] } }),
      "POST /api/items/i1/start": () => {
        started = true;
        return { body: { ok: true } };
      },
    });

    await column("Incoming").findByText("Ready one");
    await userEvent.click(column("Incoming").getByRole("button", { name: "Queue" }));

    expect(fetchMock).toHaveBeenCalledWith("/api/items/i1/start", expect.objectContaining({ method: "POST" }));
    expect(await column("Next up").findByText("Ready one")).toBeInTheDocument();
    expect(column("Incoming").queryByText("Ready one")).not.toBeInTheDocument();
  });

  it("only ready items that aren't queued offer Queue", async () => {
    await renderBoard(itemsRoute([queued({ id: "i1", title: "Still checking", state: "checking" })]));
    await column("Incoming").findByText("Still checking");
    expect(column("Incoming").queryByRole("button", { name: "Queue" })).not.toBeInTheDocument();
  });

  it("Next up says one at a time and marks the first item Starts next", async () => {
    await renderBoard(
      itemsRoute([
        queued({ id: "i1", title: "Queued later", state: "ready", buildQueuedAt: 2_000 }),
        queued({ id: "i2", title: "Queued first", state: "ready", buildQueuedAt: 1_000 }),
      ]),
    );

    await column("Next up").findByText("Queued first");
    expect(column("Next up").getByText("In this order")).toBeInTheDocument();
    expect(column("Next up").getByText("1 at a time")).toBeInTheDocument();
    const rows = column("Next up").getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("Queued first");
    expect(rows[0]).toHaveTextContent("Starts next");
    expect(rows[1]).toHaveTextContent("Queued later");
    expect(rows[1]).not.toHaveTextContent("Starts next");
  });

  it("an in-progress card shows the timer, Pi and the live line", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(Date.parse("2026-12-02T10:14:32Z"));
    await renderBoard({
      ...itemsRoute([queued({ id: "i3", title: "Building one", state: "building", run: runSummary() })]),
      "GET /api/items/i3": { body: detail([runEvent(1, "Created branch"), runEvent(2, "Fixing expiry check")]) },
    });

    const progress = column("In progress");
    expect(await progress.findByText("Fixing expiry check")).toBeInTheDocument();
    expect(progress.getByText("Pi")).toBeInTheDocument();
    expect(progress.getByText("π")).toBeInTheDocument();
    expect(progress.getByText(/^14:3\d$/)).toBeInTheDocument();
    // Collapsed, the card shows only the latest line.
    expect(progress.queryByText("Created branch")).not.toBeInTheDocument();
  });

  it("first click on an in-progress card shows the last steps and Open feed", async () => {
    await renderBoard({
      ...itemsRoute([queued({ id: "i3", title: "Building one", state: "building", run: runSummary() })]),
      "GET /api/items/i3": { body: detail([runEvent(1, "Created branch"), runEvent(2, "Wrote 8 tests"), runEvent(3, "Fixing expiry check")]) },
    });

    const toggle = await column("In progress").findByRole("button", { name: /Building one/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(column("In progress").queryByRole("button", { name: "Open feed" })).not.toBeInTheDocument();
    await column("In progress").findByText("Fixing expiry check");

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(column("In progress").getByText("Created branch")).toBeInTheDocument();
    expect(column("In progress").getByText("Wrote 8 tests")).toBeInTheDocument();
    expect(column("In progress").getByText("now")).toBeInTheDocument();

    await userEvent.click(column("In progress").getByRole("button", { name: "Open feed" }));
    expect(await screen.findByRole("heading", { name: "Item page i3" })).toBeInTheDocument();
  });

  it("a waiting item offers Answer on the ticket, not Answer", async () => {
    await renderBoard(
      itemsRoute([
        queued({
          id: "i4",
          title: "Waiting one",
          state: "waiting",
          externalUrl: "https://github.com/acme/app/issues/7",
          openQuestions: ["Which provider?", "Is SSO in scope?"],
        }),
      ]),
    );

    const needs = column("Needs you");
    const link = await needs.findByRole("link", { name: "Answer on the ticket" });
    expect(link).toHaveAttribute("href", "https://github.com/acme/app/issues/7");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(needs.queryByRole("button", { name: "Answer" })).not.toBeInTheDocument();
    expect(needs.getByText("Which provider?")).toBeInTheDocument();
    expect(needs.getByText("Is SSO in scope?")).toBeInTheDocument();
  });

  it("a run waiting on the user offers Answer", async () => {
    await renderBoard({
      ...itemsRoute([queued({ id: "i2", title: "Asks a question", state: "building", run: runSummary({ status: "needs_you", needsYou: true }) })]),
      "GET /api/items/i2": { body: detail([], { status: "needs_you", question: "Which provider should send receipt emails?", questionKind: "ask" }) },
    });

    const needs = column("Needs you");
    expect(await needs.findByText("Which provider should send receipt emails?")).toBeInTheDocument();
    expect(needs.queryByRole("link", { name: "Answer on the ticket" })).not.toBeInTheDocument();
    await userEvent.click(needs.getByRole("button", { name: "Answer" }));
    expect(await screen.findByRole("heading", { name: "Item page i2" })).toBeInTheDocument();
  });

  it("an item needing attention says why, and a failed build offers Retry", async () => {
    let retried = false;
    await renderBoard({
      ...itemsRoute([
        queued({ id: "i1", title: "Judged badly", state: "checking", needsAttention: "check_failed" }),
        queued({
          id: "i2",
          title: "Fell over",
          state: "failed",
          run: runSummary({ status: "failed", outcome: "The agent produced no changes." }),
        }),
      ]),
      "POST /api/items/i2/retry": () => {
        retried = true;
        return { body: { ok: true } };
      },
    });

    await column("Needs you").findByText("Judged badly");
    expect(within(card("Judged badly")).getByText(attentionReason("check_failed"))).toBeInTheDocument();
    expect(within(card("Judged badly")).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(within(card("Fell over")).getByText("The agent produced no changes.")).toBeInTheDocument();
    await userEvent.click(within(card("Fell over")).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(retried).toBe(true));
  });

  it("collapsing a column turns it into a strip, and the toolbar toggle agrees", async () => {
    await renderBoard(itemsRoute([queued({ id: "i1", title: "Triaging one", state: "triaging" })]));
    await column("Incoming").findByText("Triaging one");
    const toolbar = within(screen.getByRole("group", { name: "Columns" }));
    expect(toolbar.getByRole("button", { name: "Incoming" })).toHaveAttribute("aria-pressed", "true");

    await userEvent.click(column("Incoming").getByRole("button", { name: "Collapse Incoming" }));

    expect(screen.queryByRole("region", { name: "Incoming" })).not.toBeInTheDocument();
    expect(toolbar.getByRole("button", { name: "Incoming" })).toHaveAttribute("aria-pressed", "false");
    const strip = screen.getByRole("button", { name: "Expand Incoming" });
    expect(strip).toHaveAttribute("aria-expanded", "false");
    expect(strip).toHaveTextContent("1");
    expect(JSON.parse(localStorage.getItem("phil.board.p1")!)).toEqual({ hidden: ["incoming"], window: "3d" });

    await userEvent.click(strip);
    expect(column("Incoming").getByText("Triaging one")).toBeInTheDocument();
    expect(toolbar.getByRole("button", { name: "Incoming" })).toHaveAttribute("aria-pressed", "true");

    await userEvent.click(toolbar.getByRole("button", { name: "Incoming" }));
    expect(screen.getByRole("button", { name: "Expand Incoming" })).toBeInTheDocument();
  });

  it("the Done window picks which merged items show", async () => {
    const day = 86_400_000;
    await renderBoard(
      itemsRoute([
        queued({ id: "i1", title: "Merged today", state: "merged", mergedAt: Date.now() - 3_600_000 }),
        queued({ id: "i2", title: "Merged last week", state: "merged", mergedAt: Date.now() - 5 * day }),
      ]),
    );

    await column("Done").findByText("Merged today");
    expect(column("Done").queryByText("Merged last week")).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Show done from"), "Last 7 days");
    expect(column("Done").getByText("Merged last week")).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("phil.board.p1")!).window).toBe("7d");
  });

  // Ported from the old queue's tests.
  it("a budget-held item shows the waiting reason on its card, and a factory_budget pause its paused reason", async () => {
    const waiting = "Waiting for budget: this week's $5.00 limit is nearly used (resets Monday).";
    const paused = "Paused: this week's budget ($5.00) is reached. It resets Monday 00:00, or raise the limit in Settings.";
    await renderBoard({
      ...itemsRoute([
        queued({ id: "i1", title: "Waits", state: "ready", buildQueuedAt: 1, budgetReason: waiting }),
        queued({ id: "i2", title: "Paused build", state: "building", run: runSummary({ status: "needs_you", needsYou: true }), budgetReason: paused }),
        queued({ id: "i3", title: "Free", state: "ready", buildQueuedAt: 2 }),
      ]),
      "GET /api/items/i2": { body: detail([], { status: "needs_you", question: "Raise the budget?", questionKind: "factory_budget" }) },
    });

    await screen.findByText("Waits");
    expect(within(screen.getByText("Waits").closest("li")!).getByText(waiting)).toBeInTheDocument();
    expect(within(card("Paused build")).getByText(paused)).toBeInTheDocument();
    expect(within(screen.getByText("Free").closest("li")!).queryByText(/budget/i)).not.toBeInTheDocument();
  });

  it("cards show Ticket sync failed and retrying notes, and merged items don't", async () => {
    await renderBoard({
      ...itemsRoute([
        queued({ id: "i1", title: "Failed sync", state: "pr_open", syncState: "failed" }),
        queued({ id: "i2", title: "Retrying sync", state: "building", syncState: "retrying" }),
        queued({ id: "i3", title: "Shipped one", state: "merged", mergedAt: Date.now(), syncState: "in_sync" }),
      ]),
      "GET /api/items/i2": { body: detail([], null) },
    });

    await screen.findByText("Failed sync");
    expect(within(card("Failed sync")).getByText("Ticket sync failed")).toBeInTheDocument();
    expect(within(card("Retrying sync")).getByText("Ticket sync retrying")).toBeInTheDocument();
    expect(within(card("Shipped one")).queryByText(/Ticket sync/)).not.toBeInTheDocument();
  });

  it("a run gone quiet says Stuck?, and a run waiting on the user doesn't", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(Date.parse("2026-12-02T10:14:00Z"));
    const started = Date.parse("2026-12-02T10:00:00Z");
    await renderBoard({
      ...itemsRoute([
        queued({ id: "i1", title: "Asks a question", state: "building", run: runSummary({ status: "needs_you", needsYou: true, stuck: false }) }),
        queued({ id: "i2", title: "Goes quiet", state: "building", run: runSummary({ stage: "review", stuck: true, lastActivityAt: started + 60_000 }) }),
      ]),
      "GET /api/items/i1": { body: detail([], { status: "needs_you", question: "Which one?" }) },
      "GET /api/items/i2": { body: detail([]) },
    });

    await screen.findByText("Goes quiet");
    expect(within(card("Goes quiet")).getByText("Stuck? No activity for 13 min.")).toBeInTheDocument();
    expect(within(card("Asks a question")).queryByText(/Stuck\?/)).not.toBeInTheDocument();
  });

  it("does not turn an unsafe ticket URL into a link, and renders ticket text as text", async () => {
    await renderBoard(
      itemsRoute([
        queued({ id: "i1", title: "<img src=x onerror=alert(1)>", state: "waiting", externalUrl: "javascript:alert(1)", openQuestions: ["Why?"] }),
      ]),
    );
    const needs = column("Needs you");
    expect(await needs.findByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(needs.queryByRole("link", { name: "Answer on the ticket" })).not.toBeInTheDocument();
    expect(document.querySelector("img[src='x']")).toBeNull();
  });

  it("a card's title opens the item", async () => {
    await renderBoard(itemsRoute([queued({ id: "i1", title: "Triaging one", state: "triaging" })]));
    await userEvent.click(await column("Incoming").findByRole("button", { name: "Triaging one" }));
    expect(await screen.findByRole("heading", { name: "Item page i1" })).toBeInTheDocument();
  });

  it("polls the items every 10 seconds and the live lines every 5", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = await renderBoard({
      ...itemsRoute([queued({ id: "i3", title: "Building one", state: "building", run: runSummary() })]),
      "GET /api/items/i3": { body: detail([runEvent(1, "Created branch"), runEvent(2, "Reading the code")]) },
      "GET /api/items/i3?after=2": { body: detail([runEvent(3, "Running the linter")]) },
    });
    await column("In progress").findByText("Reading the code");
    const calls = (path: string) => fetchMock.mock.calls.filter(([url]) => String(url) === path).length;
    expect(calls("/api/projects/p1/items")).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await column("In progress").findByText("Running the linter")).toBeInTheDocument();
    expect(calls("/api/items/i3?after=2")).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(calls("/api/projects/p1/items")).toBe(2);
  });
});

describe("Project layout", () => {
  it("puts the project in the breadcrumbs and links the repo", async () => {
    await renderBoard({ ...itemsRoute([]), "GET /api/spend": { body: spendResponse() } }, { shell: true });
    const crumbs = within(await screen.findByRole("navigation", { name: "Breadcrumb" }));
    expect(crumbs.getByRole("link", { name: "Projects" })).toHaveAttribute("href", "/projects");
    expect(await crumbs.findByText("Acme app")).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "github / acme/app" })).toHaveAttribute("href", "https://github.com/acme/app");
    const views = within(screen.getByRole("navigation", { name: "Project views" }));
    expect(views.getByRole("link", { name: "Board" })).toHaveAttribute("aria-current", "page");
    expect(views.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/projects/p1/settings");
  });

  it("says so when the project doesn't exist", async () => {
    stubFetch({ "GET /api/projects": { body: { projects: [] } }, ...itemsRoute([]) });
    render(
      <MantineProvider theme={theme} forceColorScheme="dark" env="test">
        <MemoryRouter initialEntries={["/projects/p1"]}>
          <Routes>
            <Route path="/projects/:id" element={<ProjectLayout />}>
              <Route index element={<ProjectBoardPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </MantineProvider>,
    );
    expect(await screen.findByText("That project doesn't exist.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "All projects" })).toHaveAttribute("href", "/projects");
  });
});
