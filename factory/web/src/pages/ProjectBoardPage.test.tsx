import { MantineProvider } from "@mantine/core";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it } from "vitest";
import type { QueueItem } from "../api";
import { item, project, stubFetch } from "../test/utils";
import { theme } from "../theme";
import { ProjectBoardPage } from "./ProjectBoardPage";
import { ProjectLayout } from "./ProjectLayout";

function renderAt(url: string) {
  return render(
    <MantineProvider theme={theme} forceColorScheme="dark">
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path="/projects/:id" element={<ProjectLayout />}>
            <Route index element={<ProjectBoardPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
}

const waiting: QueueItem = { ...item({ id: "i1", state: "waiting", openQuestions: ["Which provider?"] }), run: null, syncState: "in_sync" };

// An item's address (the board as lanes, the chat and the sidebar) is tested in ItemView.test.tsx.
describe("ProjectBoardPage", () => {
  it("the board alone has no sidebar", async () => {
    stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": { body: { items: [waiting] } },
    });
    renderAt("/projects/p1");
    await screen.findByText("Add dark mode");
    expect(screen.queryByRole("complementary", { name: /Agent detail/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Chat" })).toBeInTheDocument();
  });
});
