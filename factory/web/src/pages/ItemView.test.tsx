import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../api";
import { FakeSocket, item, project, stubFetch } from "../test/utils";
import { theme } from "../theme";
import { ItemView } from "./ItemView";
import { ProjectBoardPage } from "./ProjectBoardPage";
import { ProjectLayout } from "./ProjectLayout";

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function renderAt(url: string) {
  return render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/projects/:id" element={<ProjectLayout />}>
            <Route index element={<ProjectBoardPage />} />
            <Route path="items/:itemId" element={<ItemView />} />
          </Route>
        </Routes>
        <Where />
      </MemoryRouter>
    </MantineProvider>,
  );
}

const waiting: QueueItem = { ...item({ id: "i1", state: "waiting", openQuestions: ["Which provider?"] }), run: null, syncState: "in_sync" };
const queued: QueueItem = {
  ...item({ id: "i2", externalKey: "ENG-2", title: "Fix the login page", state: "ready", buildQueuedAt: Date.now() - 60_000 }),
  run: null,
  syncState: "in_sync",
};
const day = 86_400_000;
const mergedRecently: QueueItem = {
  ...item({ id: "i3", externalKey: "ENG-3", title: "Merged yesterday", state: "merged", mergedAt: Date.now() - day }),
  run: null,
  syncState: "in_sync",
};
const mergedLongAgo: QueueItem = {
  ...item({ id: "i4", externalKey: "ENG-4", title: "Merged last month", state: "merged", mergedAt: Date.now() - 20 * day }),
  run: null,
  syncState: "in_sync",
};

function detail(over: Parameters<typeof item>[0]) {
  return { body: { item: item(over), events: [], modelCalls: [], run: null, feed: [], runs: [], sync: { state: "in_sync", failed: [] } } };
}

function stubProject(items: QueueItem[]) {
  vi.stubGlobal("WebSocket", FakeSocket);
  return stubFetch({
    "GET /api/projects": { body: { projects: [project] } },
    "GET /api/projects/p1/items": { body: { items } },
    "POST /api/projects/p1/chats": { status: 201, body: { chat: { id: "c1" } } },
    "GET /api/items/i1": detail({ id: "i1", state: "waiting" }),
    "GET /api/items/i2": detail({ id: "i2", externalKey: "ENG-2", title: "Fix the login page", state: "ready" }),
  });
}

beforeEach(() => FakeSocket.reset());

describe("ItemView", () => {
  it("the item view shows lanes, chat and the sidebar", async () => {
    stubProject([waiting, queued]);
    renderAt("/projects/p1/items/i1");

    const sidebar = await screen.findByRole("complementary", { name: "Agent detail, ENG-1" });
    expect(await within(sidebar).findByRole("heading", { name: "Add dark mode" })).toBeInTheDocument();

    // The board as stacked lanes: all six columns in board order, empty ones with a count of 0.
    const lanes = screen.getByRole("region", { name: "Board" });
    const toggles = within(lanes).getAllByRole("button", { expanded: true });
    expect(toggles.map((t) => t.textContent)).toEqual(["Incoming0−", "Next up1−", "In progress0−", "Needs you1−", "In review0−", "Done0−"]);
    expect(within(lanes).getByRole("link", { name: "Full board" })).toHaveAttribute("href", "/projects/p1");
    // The item's title shows in its lane as well as in the sidebar.
    expect(within(lanes).getByText("Add dark mode")).toBeInTheDocument();

    // The project chat is the middle pane; the Chat button and its side panel are not offered here.
    const chat = screen.getByRole("complementary", { name: "Project chat" });
    expect(within(chat).getAllByRole("heading", { name: "# Acme app" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /# Acme app/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole("complementary", { name: "Project chat" })).toHaveLength(1);
  });

  it("the viewed item is marked current in its lane", async () => {
    stubProject([waiting, queued]);
    renderAt("/projects/p1/items/i1");

    const lanes = await screen.findByRole("region", { name: "Board" });
    const needs = within(lanes).getByRole("list", { name: "Needs you" });
    const current = within(needs).getByRole("button", { name: /ENG-1/ });
    expect(current).toHaveAttribute("aria-current", "true");
    expect(within(lanes).getByRole("button", { name: /ENG-2/ })).not.toHaveAttribute("aria-current");
  });

  it("closing the sidebar returns to the board", async () => {
    const user = userEvent.setup();
    stubProject([waiting, queued]);
    renderAt("/projects/p1/items/i1");

    await screen.findByRole("complementary", { name: "Agent detail, ENG-1" });
    await user.click(screen.getByRole("button", { name: "Close agent detail" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/projects\/p1$/));
    expect(screen.queryByRole("complementary", { name: /Agent detail/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Board" })).not.toBeInTheDocument();
  });

  it("an item of another project opens under its own project", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const other = { ...project, id: "p2", name: "Other app" };
    stubFetch({
      "GET /api/projects": { body: { projects: [project, other] } },
      "GET /api/projects/p1/items": { body: { items: [waiting] } },
      "GET /api/projects/p2/items": { body: { items: [] } },
      "POST /api/projects/p1/chats": { status: 201, body: { chat: { id: "c1" } } },
      "POST /api/projects/p2/chats": { status: 201, body: { chat: { id: "c2" } } },
      "GET /api/items/i9": detail({ id: "i9", projectId: "p2", externalKey: "ENG-9", title: "Elsewhere" }),
    });
    renderAt("/projects/p1/items/i9");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/projects\/p2\/items\/i9$/));
    expect(await screen.findByRole("heading", { name: "# Other app" })).toBeInTheDocument();
  });

  it("choosing another row switches the sidebar", async () => {
    const user = userEvent.setup();
    stubProject([waiting, queued]);
    renderAt("/projects/p1/items/i1");

    await screen.findByRole("complementary", { name: "Agent detail, ENG-1" });
    await user.click(screen.getByRole("button", { name: /ENG-2/ }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/projects/p1/items/i2"));
    const sidebar = await screen.findByRole("complementary", { name: "Agent detail, ENG-2" });
    expect(await within(sidebar).findByRole("heading", { name: "Fix the login page" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /ENG-2/ })).toHaveAttribute("aria-current", "true");
  });

  it("a lane collapses and expands from its header", async () => {
    const user = userEvent.setup();
    stubProject([waiting, queued]);
    renderAt("/projects/p1/items/i1");

    const lanes = await screen.findByRole("region", { name: "Board" });
    const toggle = within(lanes).getByRole("button", { name: /^Next up/ });
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveTextContent("+");
    expect(within(lanes).queryByRole("button", { name: /ENG-2/ })).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(lanes).getByRole("button", { name: /ENG-2/ })).toBeInTheDocument();
  });

  it("the Done lane keeps to the board's Done window", async () => {
    localStorage.setItem("phil.board.p1", JSON.stringify({ hidden: [], window: "7d" }));
    stubProject([waiting, mergedRecently, mergedLongAgo]);
    renderAt("/projects/p1/items/i1");

    const lanes = await screen.findByRole("region", { name: "Board" });
    const done = within(lanes).getByRole("list", { name: "Done" });
    expect(within(done).getByText("Merged yesterday")).toBeInTheDocument();
    expect(within(lanes).queryByText("Merged last month")).not.toBeInTheDocument();
  });
});
