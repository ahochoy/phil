import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project, QueueItem } from "../api";
import { FakeSocket, item, project, renderRoute, runEvent, runSummary, stubFetch } from "../test/utils";
import { defaultChannel, Home } from "./Home";

const householder: Project = { ...project, id: "p1", name: "Householder", icon: "pebble" };
const mediaplex: Project = { ...project, id: "p2", name: "Mediaplex", icon: "bean" };
const oldCli: Project = { ...project, id: "p3", name: "Phil CLI", icon: "drop", archivedAt: Date.parse("2026-11-01T00:00:00Z") };

function queued(over: Parameters<typeof item>[0], run: QueueItem["run"] = null): QueueItem {
  return { ...item(over), run, syncState: "in_sync" };
}

// Wednesday 2 December 2026, midday in the browser's own time.
const NOW = new Date(2026, 11, 2, 12, 0).getTime();
const HOUR = 3_600_000;

describe("defaultChannel", () => {
  it("Home opens on the project that needs you", () => {
    const items = {
      p1: [queued({ id: "a", projectId: "p1", state: "building", updatedAt: 500 }, runSummary())],
      p2: [queued({ id: "b", projectId: "p2", state: "waiting", updatedAt: 100 })],
    };
    expect(defaultChannel([householder, mediaplex], items)).toBe("p2");
  });

  it("…otherwise on the most recently active project", () => {
    const items = {
      p1: [queued({ id: "a", projectId: "p1", state: "pr_open", updatedAt: 100 })],
      p2: [queued({ id: "b", projectId: "p2", state: "checking", updatedAt: 900 })],
      // An archived project never gets the chat, however recent its work.
      p3: [queued({ id: "c", projectId: "p3", state: "waiting", updatedAt: 5000 })],
    };
    expect(defaultChannel([householder, mediaplex, oldCli], items)).toBe("p2");
    expect(defaultChannel([householder, mediaplex], { p1: [], p2: [] })).toBe("p1");
    expect(defaultChannel([oldCli], {})).toBeNull();
  });
});

function stubHome(items: Record<string, QueueItem[]>, extra: Parameters<typeof stubFetch>[0] = {}) {
  vi.stubGlobal("WebSocket", FakeSocket);
  return stubFetch({
    "GET /api/projects": { body: { projects: [householder, mediaplex, oldCli] } },
    "GET /api/projects/p1/items": { body: { items: items.p1 ?? [] } },
    "GET /api/projects/p2/items": { body: { items: items.p2 ?? [] } },
    "POST /api/projects/p1/chats": { status: 201, body: { chat: { id: "c1" } } },
    "POST /api/projects/p2/chats": { status: 201, body: { chat: { id: "c2" } } },
    ...extra,
  });
}

beforeEach(() => FakeSocket.reset());

describe("Home", () => {
  it("channel tabs list active projects only, with a red marker when one needs you", async () => {
    stubHome({ p2: [queued({ id: "b", projectId: "p2", state: "waiting" })] });
    renderRoute(<Home />, "/");

    const tabs = await screen.findByRole("group", { name: "Project chats" });
    await waitFor(() => expect(within(tabs).getAllByRole("button")).toHaveLength(2));
    const [first, second] = within(tabs).getAllByRole("button");
    expect(first).toHaveTextContent("# Householder");
    expect(second).toHaveTextContent("# Mediaplex");
    expect(within(tabs).queryByRole("button", { name: /Phil CLI/ })).not.toBeInTheDocument();
    await waitFor(() => expect(within(second).getByRole("img", { name: "Needs you" })).toBeInTheDocument());
    expect(within(first).queryByRole("img", { name: "Needs you" })).not.toBeInTheDocument();
    // The project that needs you is the one open.
    await waitFor(() => expect(second).toHaveAttribute("aria-pressed", "true"));
    expect(first).toHaveAttribute("aria-pressed", "false");
  });

  it("switching a tab switches the chat", async () => {
    stubHome({ p1: [queued({ id: "a", projectId: "p1", state: "waiting" })] });
    renderRoute(<Home />, "/");

    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    expect(FakeSocket.last().url).toContain("/api/projects/p1/chat");

    const user = userEvent.setup();
    const channels = await screen.findByRole("group", { name: "Project chats" });
    await user.click(within(channels).getByRole("button", { name: /Mediaplex/ }));
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
    expect(FakeSocket.last().url).toContain("/api/projects/p2/chat");
    expect(FakeSocket.instances[0].closed).toBe(true);
    expect(within(screen.getByRole("group", { name: "Project chats" })).getByRole("button", { name: /Mediaplex/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("a project card shows its chip, bar, NOW and RECENTLY", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const building = queued(
      { id: "i1", projectId: "p1", externalKey: "HH-1", title: "Email verification", state: "building", updatedAt: NOW - HOUR },
      runSummary(),
    );
    const needsYou = queued({ id: "i2", projectId: "p1", externalKey: "HH-2", title: "Pick an email provider", state: "waiting" });
    const merged = (id: string, title: string, mergedAt: number) =>
      queued({ id, projectId: "p1", title, state: "merged", mergedAt, updatedAt: NOW });
    stubHome(
      {
        p1: [
          building,
          needsYou,
          queued({ id: "i3", projectId: "p1", state: "checking" }),
          merged("m1", "Verify email template", new Date(2026, 10, 30, 9, 0).getTime()),
          merged("m2", "Merged signup form copy", NOW - 2 * HOUR),
          merged("m3", "Synced the Loops audience", new Date(2026, 11, 1, 15, 0).getTime()),
          merged("m4", "Too old to show", new Date(2026, 10, 20, 9, 0).getTime()),
        ],
      },
      {
        "GET /api/items/i1": {
          body: { item: building, events: [], modelCalls: [], run: null, feed: [runEvent(1, "Reading the spec"), runEvent(2, "Writing tests for email verification")], runs: [], sync: { state: "in_sync", failed: [] } },
        },
      },
    );
    renderRoute(<Home />, "/");

    const card = await screen.findByRole("link", { name: /Householder/ });
    expect(card).toHaveAttribute("href", "/projects/p1");
    await waitFor(() => expect(within(card).getByText("Needs you", { selector: "span" })).toBeInTheDocument());

    // The bar has a segment per non-empty column, and the legend counts them. Done keeps the board's window
    // (3 days by default), so the item merged on 20 November is left out.
    const bar = within(card).getByRole("img", { name: /items:/ });
    expect(bar).toHaveAccessibleName("6 items: 1 incoming, 1 in progress, 1 needs you, 3 done");
    const legend = within(card).getByRole("list", { name: "Columns" });
    expect(within(legend).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Incoming1", "In progress1", "Needs you1", "Done3"]);

    const now = within(card).getByRole("list", { name: "Now" });
    expect(await within(now).findByText("Writing tests for email verification")).toBeInTheDocument();
    expect(within(now).getByText("Pick an email provider")).toBeInTheDocument();

    const recently = within(card).getByRole("list", { name: "Recently" });
    expect(within(recently).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "2h agoMerged signup form copy",
      "YdaySynced the Loops audience",
      "MonVerify email template",
    ]);
  });

  it("a project whose items fail to load shows the error on its card only", async () => {
    stubHome({}, { "GET /api/projects/p2/items": { status: 500, body: { error: "database down" } } });
    renderRoute(<Home />, "/");

    const broken = await screen.findByRole("link", { name: /Mediaplex/ });
    await waitFor(() => expect(within(broken).getByText(/database down/)).toBeInTheDocument());
    const fine = screen.getByRole("link", { name: /Householder/ });
    expect(within(fine).queryByText(/database down/)).not.toBeInTheDocument();
    expect(within(fine).getByText("On track")).toBeInTheDocument();
  });

  it("with no active projects Home shows the empty state", async () => {
    stubFetch({ "GET /api/projects": { body: { projects: [oldCli] } } });
    renderRoute(<Home />, "/");

    expect(await screen.findByText("No active projects yet.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Add project" })).toHaveAttribute("href", "/projects/new");
    expect(screen.queryByRole("group", { name: "Project chats" })).not.toBeInTheDocument();
    await act(() => Promise.resolve());
  });
});
