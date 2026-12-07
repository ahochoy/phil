import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useParams } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { theme } from "./theme";
import { item, project, spendResponse, stubFetch } from "./test/utils";
import userEvent from "@testing-library/user-event";

// The pages have their own tests; here each one only reports where it was rendered.
function Probe({ name }: { name: string }) {
  const { pathname } = useLocation();
  const params = useParams();
  return (
    <div>
      <h1>{name}</h1>
      <p data-testid="path">{pathname}</p>
      <p data-testid="params">{JSON.stringify(params)}</p>
    </div>
  );
}
vi.mock("./projects/ProjectSettingsPage", () => ({ ProjectSettingsPage: () => <Probe name="Project settings" /> }));
vi.mock("./projects/ProjectLinksPage", () => ({ ProjectLinksPage: () => <Probe name="Docs and links page" /> }));
vi.mock("./projects/ProjectsPage", () => ({
  ProjectsPage: ({ adding }: { adding?: boolean }) => <Probe name={adding ? "Projects page with Add project open" : "Projects page"} />,
}));
vi.mock("./pages/ProjectBoardPage", () => ({ ProjectBoardPage: () => <Probe name="Board page" /> }));
vi.mock("./pages/ItemView", () => ({ ItemView: () => <Probe name="Item view" /> }));
vi.mock("./home/Home", () => ({ Home: () => <Probe name="Home page" /> }));
vi.mock("./history/HistoryPage", () => ({
  HistoryPage: ({ projectId }: { projectId?: string }) => <Probe name={projectId ? `History of ${projectId}` : "History page"} />,
}));

/** What a project's layout loads around the page it frames. */
function stubProjectScreens() {
  return stubFetch({
    "GET /api/projects": { body: { projects: [project] } },
    "GET /api/projects/p1/items": { body: { items: [] } },
    "GET /api/spend": { body: spendResponse() },
  });
}

function renderApp(url: string) {
  return render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter initialEntries={[url]}>
        <App />
      </MemoryRouter>
    </MantineProvider>,
  );
}

describe("App routes", () => {
  it("an old item link redirects to the item's view inside its project", async () => {
    stubFetch({
      "GET /api/items/i1": { body: { item: item({ id: "i1", projectId: "p1" }) } },
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": { body: { items: [] } },
      "GET /api/spend": { body: spendResponse() },
    });
    renderApp("/items/i1");
    expect(await screen.findByRole("heading", { name: "Item view" })).toBeInTheDocument();
    expect(screen.getByTestId("path")).toHaveTextContent("/projects/p1/items/i1");
    expect(screen.getByTestId("params")).toHaveTextContent('"id":"p1"');
    expect(screen.getByTestId("params")).toHaveTextContent('"itemId":"i1"');
  });

  it("an old item link to a missing item says so", async () => {
    stubFetch({ "GET /api/items/gone": { status: 404, body: { error: "not found" } } });
    renderApp("/items/gone");
    const main = within(await screen.findByRole("main"));
    expect(await main.findByText("That item doesn't exist.")).toBeInTheDocument();
    expect(main.getByRole("link", { name: "Home" })).toHaveAttribute("href", "/");
  });

  it("an old item link that fails to load says why and offers a way Home", async () => {
    stubFetch({ "GET /api/items/i1": { status: 500, body: { error: "database down" } } });
    renderApp("/items/i1");
    const main = within(await screen.findByRole("main"));
    expect(await main.findByRole("alert")).toHaveTextContent("Couldn't open this item: database down");
    expect(main.getByRole("link", { name: "Home" })).toHaveAttribute("href", "/");
  });

  it("a project's address shows its board inside the project layout, with breadcrumbs in place of the nav", async () => {
    stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": { body: { items: [] } },
      "GET /api/spend": { body: spendResponse() },
    });
    renderApp("/projects/p1");
    expect(await screen.findByRole("heading", { name: "Board page" })).toBeInTheDocument();
    expect(screen.getByTestId("params")).toHaveTextContent('"id":"p1"');
    const crumbs = within(await screen.findByRole("navigation", { name: "Breadcrumb" }));
    expect(crumbs.getByText("Acme app")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Main" })).not.toBeInTheDocument();
  });

  it("leaving the project puts the main nav back", async () => {
    stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": { body: { items: [] } },
      "GET /api/spend": { body: spendResponse() },
    });
    renderApp("/projects/p1");
    await screen.findByRole("navigation", { name: "Breadcrumb" });
    await userEvent.click(screen.getByRole("link", { name: "Projects" }));
    expect(await screen.findByRole("heading", { name: "Projects page" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Main" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Breadcrumb" })).not.toBeInTheDocument();
  });

  it("the root address is Home; the projects list keeps its own address", async () => {
    stubFetch({ "GET /api/spend": { body: spendResponse() } });
    renderApp("/");
    expect(await screen.findByRole("heading", { name: "Home page" })).toBeInTheDocument();
    const nav = within(screen.getByRole("navigation", { name: "Main" }));
    expect(nav.getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
  });

  it("the edit URL redirects to project settings", async () => {
    stubProjectScreens();
    renderApp("/projects/p1/edit");
    expect(await screen.findByRole("heading", { name: "Project settings" })).toBeInTheDocument();
    expect(screen.getByTestId("path")).toHaveTextContent("/projects/p1/settings");
  });

  it("project settings sit inside the project layout, under its sub-nav", async () => {
    stubProjectScreens();
    renderApp("/projects/p1/settings");
    expect(await screen.findByRole("heading", { name: "Project settings" })).toBeInTheDocument();
    const views = within(screen.getByRole("navigation", { name: "Project views" }));
    expect(views.getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    expect(within(await screen.findByRole("navigation", { name: "Breadcrumb" })).getByText("Acme app")).toBeInTheDocument();
  });

  it("the Docs and links tab shows the project's links page", async () => {
    stubProjectScreens();
    renderApp("/projects/p1/links");
    expect(await screen.findByRole("heading", { name: "Docs and links page" })).toBeInTheDocument();
    const views = within(screen.getByRole("navigation", { name: "Project views" }));
    expect(views.getByRole("link", { name: "Docs and links" })).toHaveAttribute("aria-current", "page");
  });

  it("/projects/new shows the projects list with Add project open", async () => {
    stubFetch({ "GET /api/spend": { body: spendResponse() } });
    renderApp("/projects/new");
    expect(await screen.findByRole("heading", { name: "Projects page with Add project open" })).toBeInTheDocument();
    const nav = within(screen.getByRole("navigation", { name: "Main" }));
    expect(nav.getByRole("link", { name: "Projects" })).toHaveAttribute("aria-current", "page");
  });

  it("the header marks the current section", async () => {
    renderApp("/projects");
    expect(await screen.findByRole("heading", { name: "Projects page" })).toBeInTheDocument();
    const nav = within(screen.getByRole("navigation", { name: "Main" }));
    expect(nav.getByRole("link", { name: "Projects" })).toHaveAttribute("aria-current", "page");
    expect(nav.getByRole("link", { name: "Home" })).not.toHaveAttribute("aria-current");
    expect(nav.getByRole("link", { name: "History" })).not.toHaveAttribute("aria-current");
  });

  it("/history shows the factory-wide history under the main nav", async () => {
    renderApp("/history");
    expect(await screen.findByRole("heading", { name: "History page" })).toBeInTheDocument();
    const nav = within(screen.getByRole("navigation", { name: "Main" }));
    expect(nav.getByRole("link", { name: "History" })).toHaveAttribute("aria-current", "page");
    expect(nav.getByRole("link", { name: "Projects" })).not.toHaveAttribute("aria-current");
  });

  it("a project's History tab shows its history with the project fixed", async () => {
    stubProjectScreens();
    renderApp("/projects/p1/history");
    expect(await screen.findByRole("heading", { name: "History of p1" })).toBeInTheDocument();
    const views = within(screen.getByRole("navigation", { name: "Project views" }));
    expect(views.getByRole("link", { name: "History" })).toHaveAttribute("aria-current", "page");
  });

  it("the header links to settings with an icon-only gear", async () => {
    renderApp("/projects");
    await screen.findByRole("heading", { name: "Projects page" });
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings/budget");
  });

  it("an unknown address shows the not-found page", async () => {
    renderApp("/nowhere");
    await waitFor(() => expect(screen.getByText("That page doesn't exist.")).toBeInTheDocument());
  });
});
