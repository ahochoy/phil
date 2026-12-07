import { MantineProvider } from "@mantine/core";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../api";
import { ProjectLayout } from "../pages/ProjectLayout";
import { item, project, runSummary, stubFetch } from "../test/utils";
import { theme } from "../theme";
import { HistoryPage } from "./HistoryPage";

function queued(over: Partial<QueueItem>): QueueItem {
  return { ...item(over), run: null, budgetReason: null, syncState: "in_sync", ...over };
}

const DAY = 86_400_000;
const archivedProject = { ...project, id: "p2", name: "Old shop", archivedAt: Date.now() - 5 * DAY };

function Where() {
  const { pathname, search } = useLocation();
  return <p data-testid="where">{pathname + search}</p>;
}

function renderGlobal(url = "/history") {
  return render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter initialEntries={[url]}>
        <Where />
        <Routes>
          <Route path="/history" element={<HistoryPage />} />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
}

function rowTitles() {
  return within(screen.getByRole("list", { name: "Ended items" }))
    .getAllByRole("listitem")
    .map((row) => within(row).getByRole("link").textContent);
}

/** Two projects (one archived) with ended and unfinished items. */
function stubTwoProjects(now: number) {
  return stubFetch({
    "GET /api/projects": { body: { projects: [project, archivedProject] } },
    "GET /api/projects/p1/items": {
      body: {
        items: [
          queued({ id: "i1", externalKey: "ENG-1", title: "Merged recently", state: "merged", mergedAt: now - DAY, updatedAt: now }),
          queued({ id: "i2", externalKey: "ENG-2", title: "Fell over", state: "failed", updatedAt: now - 3 * DAY, run: runSummary({ status: "failed", outcome: "The agent produced no changes." }) }),
          queued({ id: "i3", externalKey: "ENG-3", title: "Still building", state: "building", updatedAt: now }),
        ],
      },
    },
    "GET /api/projects/p2/items": {
      body: {
        items: [
          queued({ id: "i4", projectId: "p2", externalKey: "SHOP-4", title: "Dropped in the archive", state: "dropped", updatedAt: now - 2 * DAY }),
          queued({ id: "i5", projectId: "p2", externalKey: "SHOP-5", title: "Old merge", state: "merged", mergedAt: now - 40 * DAY, updatedAt: now }),
        ],
      },
    },
  });
}

describe("HistoryPage", () => {
  it("a project's history lists stopped, dropped, failed and merged items, newest first, each linking to its item", async () => {
    const now = Date.now();
    stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": {
        body: {
          items: [
            queued({ id: "i1", externalKey: "ENG-1", title: "Old merge", state: "merged", mergedAt: now - 40 * DAY, updatedAt: now }),
            queued({ id: "i2", externalKey: "ENG-2", title: "Gave up", state: "stopped", updatedAt: now - 2 * DAY, run: runSummary({ status: "stopped", outcome: "Stopped by you." }) }),
            queued({ id: "i3", externalKey: "ENG-3", title: "Not for Phil", state: "dropped", updatedAt: now - 3 * DAY }),
            queued({ id: "i4", externalKey: "ENG-4", title: "Fell over", state: "failed", updatedAt: now - DAY, run: runSummary({ status: "failed", outcome: "The agent produced no changes." }) }),
            queued({ id: "i5", externalKey: "ENG-5", title: "Still building", state: "building", updatedAt: now }),
          ],
        },
      },
    });
    render(
      <MantineProvider theme={theme} forceColorScheme="dark" env="test">
        <MemoryRouter initialEntries={["/projects/p1/history"]}>
          <Routes>
            <Route path="/projects/:id" element={<ProjectLayout />}>
              <Route path="history" element={<HistoryPage projectId="p1" />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </MantineProvider>,
    );

    const list = within(await screen.findByRole("list", { name: "Ended items" }));
    const rows = list.getAllByRole("listitem");
    expect(rows.map((row) => within(row).getByRole("link").textContent)).toEqual(["Fell over", "Gave up", "Not for Phil", "Old merge"]);
    expect(list.getByRole("link", { name: "Old merge" })).toHaveAttribute("href", "/projects/p1/items/i1");
    expect(rows[0]).toHaveTextContent("ENG-4");
    expect(rows[0]).toHaveTextContent("The agent produced no changes.");
    expect(within(rows[0]).getByRole("img", { name: "Failed" })).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent("Stopped by you.");
    expect(within(rows[1]).getByRole("img", { name: "Stopped" })).toBeInTheDocument();
    expect(within(rows[2]).getByRole("img", { name: "Dropped" })).toBeInTheDocument();
    expect(rows[3]).toHaveTextContent("Merged");
    expect(within(rows[3]).getByRole("img", { name: "Done" })).toBeInTheDocument();
    expect(screen.queryByText("Still building")).not.toBeInTheDocument();
    // The project is fixed, so there is no project filter, and no other project is loaded.
    expect(screen.queryByLabelText("Project")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Outcome")).toBeInTheDocument();
    // A project's history has one h1: the layout's (visually hidden) project name. The view adds none.
    expect(screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent)).toEqual([expect.any(String)]);
  });

  it("history lists ended items newest first across projects, archived ones too", async () => {
    stubTwoProjects(Date.now());
    renderGlobal();
    await screen.findByRole("list", { name: "Ended items" });
    expect(rowTitles()).toEqual(["Merged recently", "Dropped in the archive", "Fell over", "Old merge"]);
    const rows = within(screen.getByRole("list", { name: "Ended items" })).getAllByRole("listitem");
    // Each row says which project it belongs to, and links into that project.
    expect(rows[0]).toHaveTextContent("Acme app");
    expect(rows[1]).toHaveTextContent("Old shop");
    expect(within(rows[1]).getByRole("link")).toHaveAttribute("href", "/projects/p2/items/i4");
    // A failed item says Failed, in its label and its text.
    expect(within(rows[2]).getByRole("img", { name: "Failed" })).toBeInTheDocument();
    expect(rows[2]).toHaveTextContent("Failed");
    // The date is the same in every locale.
    expect(rows[0]).toHaveTextContent(/\d{1,2} [A-Z][a-z]{2} \d{4}/);
  });

  it("lists archived projects after active ones in the project filter", async () => {
    stubTwoProjects(Date.now());
    renderGlobal();
    const select = await screen.findByLabelText("Project");
    expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(["All projects", "Acme app", "Old shop (archived)"]);
  });

  it("the project filter narrows the list and lives in the address", async () => {
    stubTwoProjects(Date.now());
    renderGlobal();
    await screen.findByRole("list", { name: "Ended items" });
    await userEvent.selectOptions(screen.getByLabelText("Project"), "Old shop (archived)");
    expect(rowTitles()).toEqual(["Dropped in the archive", "Old merge"]);
    expect(screen.getByTestId("where")).toHaveTextContent("/history?project=p2");
  });

  it("the outcome filter narrows the list", async () => {
    stubTwoProjects(Date.now());
    renderGlobal();
    await screen.findByRole("list", { name: "Ended items" });
    const outcome = screen.getByLabelText("Outcome");
    expect(within(outcome).getAllByRole("option").map((option) => option.textContent)).toEqual(["All", "Merged", "Stopped", "Dropped", "Failed"]);
    await userEvent.selectOptions(outcome, "Merged");
    expect(rowTitles()).toEqual(["Merged recently", "Old merge"]);
    expect(screen.getByTestId("where")).toHaveTextContent("/history?outcome=merged");
    await userEvent.selectOptions(outcome, "Failed");
    expect(rowTitles()).toEqual(["Fell over"]);
    await userEvent.selectOptions(outcome, "All");
    expect(rowTitles()).toHaveLength(4);
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/history$/);
  });

  it("opens with the filters in the address applied, and says when none match", async () => {
    stubTwoProjects(Date.now());
    renderGlobal("/history?project=p1&outcome=merged");
    await screen.findByRole("list", { name: "Ended items" });
    expect(rowTitles()).toEqual(["Merged recently"]);
    expect(screen.getByLabelText("Project")).toHaveValue("p1");
    await userEvent.selectOptions(screen.getByLabelText("Outcome"), "Stopped");
    expect(await screen.findByText("No items match.")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Ended items" })).not.toBeInTheDocument();
    // The filters stay, so the user can widen them.
    expect(screen.getByLabelText("Outcome")).toBeInTheDocument();
  });

  it("says nothing has finished yet when no item has ended", async () => {
    stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": { body: { items: [queued({ id: "i3", state: "building" })] } },
    });
    renderGlobal();
    expect(await screen.findByText("Nothing has finished yet.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Outcome")).not.toBeInTheDocument();
  });

  it("a project whose items fail to load gets a note and the others still show", async () => {
    const now = Date.now();
    stubFetch({
      "GET /api/projects": { body: { projects: [project, archivedProject] } },
      "GET /api/projects/p1/items": { status: 500, body: { error: "boom" } },
      "GET /api/projects/p2/items": { body: { items: [queued({ id: "i5", projectId: "p2", title: "Old merge", state: "merged", mergedAt: now - DAY })] } },
    });
    renderGlobal();
    expect(await screen.findByRole("link", { name: "Old merge" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Couldn't load the items of Acme app.");
  });

  describe("polling", () => {
    afterEach(() => vi.useRealTimers());

    const calls = (fetchMock: ReturnType<typeof stubFetch>, path: string) => fetchMock.mock.calls.filter(([url]) => String(url) === path).length;

    it("every 10 seconds runs one more round, once per project", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const fetchMock = stubTwoProjects(Date.now());
      renderGlobal();
      await screen.findByRole("list", { name: "Ended items" });
      expect([calls(fetchMock, "/api/projects"), calls(fetchMock, "/api/projects/p1/items"), calls(fetchMock, "/api/projects/p2/items")]).toEqual([1, 1, 1]);
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect([calls(fetchMock, "/api/projects"), calls(fetchMock, "/api/projects/p1/items"), calls(fetchMock, "/api/projects/p2/items")]).toEqual([2, 2, 2]);
    });

    it("a slow round makes the next tick skip instead of overlapping it", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      let release: () => void = () => {};
      const slow = new Promise<void>((resolve) => (release = resolve));
      let projectCalls = 0;
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          if (String(input) === "/api/projects") {
            projectCalls += 1;
            return json({ projects: [project] });
          }
          await slow;
          return json({ items: [queued({ id: "i1", title: "Merged", state: "merged", mergedAt: Date.now() })] });
        }),
      );
      renderGlobal();
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(projectCalls).toBe(1);
      release();
      expect(await screen.findByRole("link", { name: "Merged" })).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(projectCalls).toBe(2);
    });

    it("a project that appears between polls doesn't bring the loading text back", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const newProject = { ...project, id: "p3", name: "Newcomer" };
      let listed = [project];
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url === "/api/projects") return json({ projects: listed });
          if (url === "/api/projects/p3/items") return new Promise<Response>(() => {});
          return json({ items: [queued({ id: "i1", title: "Merged", state: "merged", mergedAt: Date.now() })] });
        }),
      );
      renderGlobal();
      await screen.findByRole("link", { name: "Merged" });
      listed = [project, newProject];
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByRole("link", { name: "Merged" })).toBeInTheDocument();
      expect(screen.queryByText("Loading history")).not.toBeInTheDocument();
      expect(screen.getByRole("option", { name: "Newcomer" })).toBeInTheDocument();
    });
  });

  it("says when the projects can't be loaded", async () => {
    stubFetch({ "GET /api/projects": { status: 500, body: { error: "boom" } } });
    renderGlobal();
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
  });
});
