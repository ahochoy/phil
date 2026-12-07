import { MantineProvider } from "@mantine/core";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { Project, QueueItem } from "../api";
import { theme } from "../theme";
import { item, project, renderRoute, runSummary, spendResponse, stubFetch } from "../test/utils";
import { ProjectsPage } from "./ProjectsPage";

const householder: Project = {
  ...project,
  id: "p1",
  name: "Householder",
  icon: "pebble",
  description: "Mobile app for chores and bills.",
  repo: "acme/householder-app",
  sourceKind: "linear",
  sourceRef: "HH",
};
const mediaplex: Project = {
  ...project,
  id: "p2",
  name: "Mediaplex",
  icon: "bean",
  description: "Content system.",
  repo: "acme/mediaplex",
  sourceKind: "github",
  sourceRef: "acme/mediaplex",
};
const oldCli: Project = {
  ...project,
  id: "p3",
  name: "Phil CLI",
  icon: "drop",
  description: "Terminal coding agent.",
  repo: "acme/phil-agent",
  archivedAt: new Date(2026, 9, 8, 12, 0).getTime(),
};

function queued(over: Parameters<typeof item>[0], run: QueueItem["run"] = null): QueueItem {
  return { ...item(over), run, syncState: "in_sync" };
}

function Where() {
  const navigate = useNavigate();
  return (
    <>
      <p data-testid="where">{useLocation().pathname}</p>
      <button type="button" onClick={() => navigate(-1)}>
        Back
      </button>
    </>
  );
}

/** /projects/new with the modal open, reached from /before; where it leads to only reports its address. */
function renderAddRoutes() {
  return render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter initialEntries={["/before", "/projects/new"]} initialIndex={1}>
        <Routes>
          <Route path="/before" element={<Where />} />
          <Route path="/projects/new" element={<ProjectsPage adding />} />
          <Route path="/projects" element={<Where />} />
          <Route path="/projects/:id" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
}

function stubProjects(projects: Project[], items: Record<string, QueueItem[]> = {}, spendFails = false) {
  return stubFetch({
    "GET /api/projects": { body: { projects } },
    ...Object.fromEntries(projects.map((p) => [`GET /api/projects/${p.id}/items`, { body: { items: items[p.id] ?? [] } }])),
    "GET /api/spend": spendFails ? { status: 500, body: { error: "down" } } : { body: spendResponse() },
  });
}

describe("ProjectsPage", () => {
  it("rows show repo, source, building count, last activity, month spend and chip", async () => {
    const recent = Date.now() - 5 * 60_000;
    stubProjects([householder, mediaplex], {
      p1: [
        queued({ id: "a", projectId: "p1", state: "building", title: "Writing tests", updatedAt: recent }, runSummary()),
        queued({ id: "b", projectId: "p1", state: "waiting", updatedAt: recent - 3_600_000 }),
        queued({ id: "c", projectId: "p1", state: "building", updatedAt: recent - 7_200_000 }, runSummary()),
      ],
    });
    renderRoute(<ProjectsPage />, "/projects");

    const row = await screen.findByRole("link", { name: /Householder/ });
    expect(row).toHaveAttribute("href", "/projects/p1");
    expect(within(row).getByText("Mobile app for chores and bills.")).toBeInTheDocument();
    expect(within(row).getByText("acme/householder-app")).toBeInTheDocument();
    expect(within(row).getByText("Linear · HH")).toBeInTheDocument();
    // "Needs you" shows twice: in the board bar's legend and as the status chip.
    await waitFor(() => expect(within(row).getAllByText("Needs you")).toHaveLength(2));
    expect(within(row).getAllByText("Needs you").some((el) => /chip/.test(el.className))).toBe(true);
    expect(within(row).getByRole("img", { name: /3 items/ })).toBeInTheDocument();
    expect(within(row).getByText("2", { selector: "[data-cell='agents']" })).toBeInTheDocument();
    expect(within(row).getByText(/5m ago/)).toBeInTheDocument();
    expect(within(row).getByText("$8.70")).toBeInTheDocument();

    // A project with no items has no activity to report, and no spend row means $0.00.
    const other = screen.getByRole("link", { name: /Mediaplex/ });
    await waitFor(() => expect(within(other).getByText("No activity yet")).toBeInTheDocument());
    expect(within(other).getByText("GitHub · acme/mediaplex")).toBeInTheDocument();
    expect(within(other).getByText("$0.00")).toBeInTheDocument();
    expect(within(other).getByText("On track")).toBeInTheDocument();
    expect(within(other).getByText("0", { selector: "[data-cell='agents']" })).toBeInTheDocument();
  });

  it("a row is one link with nothing interactive inside it", async () => {
    stubProjects([householder]);
    renderRoute(<ProjectsPage />, "/projects");
    const row = await screen.findByRole("link", { name: /Householder/ });
    expect(row.querySelectorAll("a, button, input")).toHaveLength(0);
  });

  it("the Archived tab lists only archived projects, dimmed", async () => {
    stubProjects([householder, mediaplex, oldCli]);
    renderRoute(<ProjectsPage />, "/projects");

    const active = await screen.findByRole("link", { name: /^Active/ });
    expect(active).toHaveTextContent("Active 2");
    expect(active).toHaveAttribute("aria-current", "page");
    const archivedTab = screen.getByRole("link", { name: /^Archived/ });
    expect(archivedTab).toHaveTextContent("Archived 1");
    expect(screen.queryByRole("link", { name: /Phil CLI/ })).not.toBeInTheDocument();

    await userEvent.click(archivedTab);
    const row = await screen.findByRole("link", { name: /Phil CLI/ });
    expect(row).toHaveAttribute("href", "/projects/p3");
    expect(row.className).toMatch(/dimmed/);
    expect(within(row).getByText("Archived Oct 8")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Householder/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Archived/ })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("textbox", { name: "Search the archive" })).toBeInTheDocument();
  });

  it("the board bar counts every merge, however old", async () => {
    const longAgo = Date.now() - 40 * 86_400_000;
    stubProjects([oldCli], { p3: [queued({ id: "m", projectId: "p3", state: "merged", mergedAt: longAgo, updatedAt: longAgo })] });
    renderRoute(<ProjectsPage />, "/projects", "/projects?archived=1");
    const row = await screen.findByRole("link", { name: /Phil CLI/ });
    const bar = await within(row).findByRole("img", { name: /1 item/ });
    expect(bar).toHaveAccessibleName("1 item: 1 done");
    expect(within(row).queryByRole("img", { name: "No items" })).not.toBeInTheDocument();
    // The row still reports last activity, and the archive date sits on the chip.
    expect(within(row).getByText(/^·/)).toBeInTheDocument();
    expect(within(row).getByText("Archived Oct 8")).toBeInTheDocument();
  });

  it("a failed spend poll keeps the figures already shown", async () => {
    let calls = 0;
    const routes: Parameters<typeof stubFetch>[0] = {
      "GET /api/projects": { body: { projects: [householder] } },
      "GET /api/projects/p1/items": { body: { items: [] } },
      "GET /api/spend": () => (++calls === 1 ? { body: spendResponse() } : { status: 500, body: { error: "down" } }),
    };
    stubFetch(routes);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderRoute(<ProjectsPage />, "/projects");
      const row = await screen.findByRole("link", { name: /Householder/ });
      await waitFor(() => expect(within(row).getByText("$8.70")).toBeInTheDocument());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_500);
      });
      expect(calls).toBeGreaterThan(1);
      expect(within(row).getByText("$8.70")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the Archived tab opens straight from ?archived=1", async () => {
    stubProjects([householder, oldCli]);
    renderRoute(<ProjectsPage />, "/projects", "/projects?archived=1");
    expect(await screen.findByRole("link", { name: /Phil CLI/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Householder/ })).not.toBeInTheDocument();
  });

  it("search filters the current tab by name and description, ignoring case", async () => {
    stubProjects([householder, mediaplex, oldCli]);
    renderRoute(<ProjectsPage />, "/projects");
    const user = userEvent.setup();
    const box = await screen.findByRole("textbox", { name: "Search active projects" });

    await user.type(box, "MEDIA");
    expect(screen.getByRole("link", { name: /Mediaplex/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Householder/ })).not.toBeInTheDocument();

    await user.clear(box);
    await user.type(box, "chores");
    expect(screen.getByRole("link", { name: /Householder/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Mediaplex/ })).not.toBeInTheDocument();

    await user.clear(box);
    await user.type(box, "zzz");
    expect(screen.getByText("No projects match.")).toBeInTheDocument();
  });

  it("a paused project shows Paused and stays in the Active tab", async () => {
    stubProjects([{ ...householder, status: "paused" }]);
    renderRoute(<ProjectsPage />, "/projects");
    const row = await screen.findByRole("link", { name: /Householder/ });
    expect(within(row).getByText("Paused")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Active/ })).toHaveTextContent("Active 1");
  });

  it("with no projects it says so, and Add project links to the form", async () => {
    stubProjects([]);
    renderRoute(<ProjectsPage />, "/projects");
    expect(await screen.findByText("No projects yet.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Add project/ })).toHaveAttribute("href", "/projects/new");
  });

  it("a failed spend request shows a dash and the table still renders", async () => {
    stubProjects([householder], {}, true);
    renderRoute(<ProjectsPage />, "/projects");
    const row = await screen.findByRole("link", { name: /Householder/ });
    await waitFor(() => expect(within(row).getByText("—")).toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("/projects/new opens Add project over the list; closing it goes back to /projects", async () => {
    stubProjects([householder]);
    renderAddRoutes();
    const dialog = await screen.findByRole("dialog", { name: "Add project" });
    expect(await screen.findByRole("link", { name: /Householder/ })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByTestId("where")).toHaveTextContent("/projects");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add project" })).not.toBeInTheDocument());
    // /projects/new was replaced, so Back goes to the page before it rather than reopening the modal.
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByTestId("where")).toHaveTextContent("/before");
  });

  it("creating a project goes to its board", async () => {
    const fetchMock = stubProjects([householder]);
    const routes = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      init?.method === "POST" ? new Response(JSON.stringify({ project: { ...mediaplex, id: "p9" } }), { status: 201 }) : routes(input, init),
    );
    renderAddRoutes();
    const dialog = await screen.findByRole("dialog", { name: "Add project" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Create project" }));
    expect(await screen.findByTestId("where")).toHaveTextContent("/projects/p9");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByTestId("where")).toHaveTextContent("/before");
  });

  it("a project whose items fail to load still shows its row", async () => {
    stubFetch({
      "GET /api/projects": { body: { projects: [householder] } },
      "GET /api/projects/p1/items": { status: 500, body: { error: "boom" } },
      "GET /api/spend": { body: spendResponse() },
    });
    renderRoute(<ProjectsPage />, "/projects");
    const row = await screen.findByRole("link", { name: /Householder/ });
    await waitFor(() => expect(within(row).getByText("Couldn't load the items")).toBeInTheDocument());
  });
});
