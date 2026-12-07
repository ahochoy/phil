import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router";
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
    localStorage.setItem("phil.chatSize", JSON.stringify({ width: 500, height: null }));
    renderAt("/projects/p1");
    // Closed, the board keeps no room for the chat: the Done column is last.
    const columns = (await screen.findByRole("region", { name: "Needs you" })).parentElement!;
    expect(columns.lastElementChild).toHaveAccessibleName("Done");

    await userEvent.click(await screen.findByRole("button", { name: "Reply in chat" }));
    const panel = screen.getByRole("complementary", { name: "Project chat" });
    expect(within(panel).getByRole("heading", { name: "# Acme app" })).toBeInTheDocument();
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    // Open, it keeps the chat's width (and its gap) so the last column can scroll clear of it.
    const reserve = columns.lastElementChild as HTMLElement;
    expect(reserve).toHaveAttribute("aria-hidden", "true");
    // jsdom reorders the calc() terms, so check its parts.
    expect(reserve.style.flexBasis).toMatch(/^calc\(/);
    expect(reserve.style.flexBasis).toContain("min(500px, 70vw,");
    expect(reserve.style.flexBasis).toContain("24px");
    localStorage.removeItem("phil.chatSize");
  });

  it("switching projects while the old project's items are still loading doesn't show them", async () => {
    const second = { ...project, id: "p2", name: "Second" };
    let answerOld: (response: Response) => void = () => undefined;
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/api/projects") return reply({ projects: [project, second] });
        if (path === "/api/projects/p1/items") return new Promise<Response>((resolve) => (answerOld = resolve));
        if (path === "/api/projects/p2/items") return reply({ items: [{ ...waiting, id: "i2", projectId: "p2", title: "New project's item" }] });
        throw new Error(`unexpected request: ${path}`);
      }),
    );
    render(
      <MantineProvider theme={theme} forceColorScheme="dark" env="test">
        <MemoryRouter initialEntries={["/projects/p1"]}>
          <Link to="/projects/p2">Go to Second</Link>
          <Routes>
            <Route path="/projects/:id" element={<ProjectLayout />}>
              <Route index element={<ProjectBoardPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </MantineProvider>,
    );
    await screen.findByText("Loading the board");

    await userEvent.click(screen.getByRole("link", { name: "Go to Second" }));
    expect(await screen.findByText("New project's item")).toBeInTheDocument();

    // The first project's answer arrives late.
    answerOld(reply({ items: [{ ...waiting, title: "Old project's item" }] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText("Old project's item")).not.toBeInTheDocument();
    expect(screen.getByText("New project's item")).toBeInTheDocument();
  });
});
