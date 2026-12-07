import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it } from "vitest";
import type { QueueItem } from "../api";
import { item, project, stubFetch } from "../test/utils";
import { theme } from "../theme";
import { ProjectBoardPage } from "./ProjectBoardPage";
import { ProjectLayout } from "./ProjectLayout";

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function renderAt(url: string) {
  return render(
    <MantineProvider theme={theme} forceColorScheme="dark">
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/projects/:id" element={<ProjectLayout />}>
            <Route index element={<ProjectBoardPage />} />
            <Route path="items/:itemId" element={<ProjectBoardPage />} />
          </Route>
        </Routes>
        <Where />
      </MemoryRouter>
    </MantineProvider>,
  );
}

const waiting: QueueItem = { ...item({ id: "i1", state: "waiting", openQuestions: ["Which provider?"] }), run: null, syncState: "in_sync" };

describe("ProjectBoardPage", () => {
  it("an item's address shows the board with the item's agent sidebar beside it; closing goes back to the board", async () => {
    const user = userEvent.setup();
    stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": { body: { items: [waiting] } },
      "GET /api/items/i1": {
        body: { item: item({ state: "waiting" }), events: [], modelCalls: [], run: null, feed: [], runs: [], sync: { state: "in_sync", failed: [] } },
      },
    });
    renderAt("/projects/p1/items/i1");

    const sidebar = await screen.findByRole("complementary", { name: "Agent detail, ENG-1" });
    expect(await within(sidebar).findByRole("heading", { name: "Add dark mode" })).toBeInTheDocument();
    // The board stays beside it, with the item's card.
    expect(screen.getAllByText("Add dark mode").filter((el) => !sidebar.contains(el)).length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: "Close agent detail" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/projects\/p1$/));
    expect(screen.queryByRole("complementary", { name: /Agent detail/ })).not.toBeInTheDocument();
  });

  it("the board alone has no sidebar", async () => {
    stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": { body: { items: [waiting] } },
    });
    renderAt("/projects/p1");
    await screen.findByText("Add dark mode");
    expect(screen.queryByRole("complementary", { name: /Agent detail/ })).not.toBeInTheDocument();
  });
});
