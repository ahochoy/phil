import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueItem } from "../api";
import { FakeSocket, item, project, stubFetch } from "../test/utils";
import { theme } from "../theme";
import { ProjectBoardPage } from "./ProjectBoardPage";
import { ProjectLayout } from "./ProjectLayout";

function renderAt(url: string) {
  return render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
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

beforeEach(() => FakeSocket.reset());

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
    // The project chat waits behind the floating button, which counts the questions waiting.
    expect(screen.getByRole("button", { name: /# Acme app/ })).toHaveTextContent("1 question waiting");
    expect(screen.queryByRole("complementary", { name: "Project chat" })).not.toBeInTheDocument();
  });

  it("Reply in chat opens the floating chat", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      "GET /api/projects/p1/items": { body: { items: [waiting] } },
      "POST /api/projects/p1/chats": { status: 201, body: { chat: { id: "c1" } } },
    });
    renderAt("/projects/p1");
    await userEvent.click(await screen.findByRole("button", { name: "Reply in chat" }));
    const panel = screen.getByRole("complementary", { name: "Project chat" });
    expect(within(panel).getByRole("heading", { name: "# Acme app" })).toBeInTheDocument();
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
  });
});
