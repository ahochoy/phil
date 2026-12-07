import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { Project } from "../api";
import type { ProjectContext } from "../pages/ProjectLayout";
import { theme } from "../theme";
import { project, stubFetch } from "../test/utils";
import { ProjectLinksPage } from "./ProjectLinksPage";

function renderLinks(current: Project) {
  const replaceProject = vi.fn();
  const context: ProjectContext = { project: current, items: [], reload: vi.fn(), openChat: vi.fn(), replaceProject, chatReserve: null };
  render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter initialEntries={["/projects/p1/links"]}>
        <Routes>
          <Route element={<Outlet context={context} />}>
            <Route path="/projects/:id/links" element={<ProjectLinksPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
  return { replaceProject };
}

const linked: Project = {
  ...project,
  links: [
    { name: "Website", url: "https://philagent.dev" },
    { name: "Old link", url: "ftp://files.example.com" },
  ],
};

describe("ProjectLinksPage", () => {
  it("lists the links; each name opens its URL in a new tab, and only http(s) is a link", () => {
    stubFetch({});
    renderLinks(linked);
    const website = screen.getByRole("link", { name: "Website" });
    expect(website).toHaveAttribute("href", "https://philagent.dev/");
    expect(website).toHaveAttribute("target", "_blank");
    expect(website).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("Old link")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Old link" })).not.toBeInTheDocument();
  });

  it("an empty list says so and offers to add a link", async () => {
    stubFetch({});
    renderLinks(project);
    expect(screen.getByText("No links yet.")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Add a link" }));
    expect(screen.getByLabelText("Link name 1")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Save links" })).toBeInTheDocument();
  });

  it("Edit saves the links through updateProject and hands the project to the layout", async () => {
    const saved = { ...linked, links: [{ name: "Site", url: "https://philagent.dev" }] };
    const fetchMock = stubFetch({ "PATCH /api/projects/p1": { body: { project: saved } } });
    const { replaceProject } = renderLinks(linked);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit links" }));
    await user.clear(screen.getByLabelText("Link name 1"));
    await user.type(screen.getByLabelText("Link name 1"), "Site");
    await user.click(screen.getByRole("button", { name: "Remove link 2" }));
    await user.click(screen.getByRole("button", { name: "Save links" }));

    await waitFor(() => expect(replaceProject).toHaveBeenCalledWith(saved));
    const [, init] = fetchMock.mock.calls[0];
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ links: [{ name: "Site", url: "https://philagent.dev" }] });
    expect(screen.queryByRole("button", { name: "Save links" })).not.toBeInTheDocument();
  });

  it("a javascript: link is refused before saving", async () => {
    const fetchMock = stubFetch({});
    renderLinks(project);
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Add a link" }));
    await user.type(screen.getByLabelText("Link name 1"), "Trick");
    await user.type(screen.getByLabelText("Link URL 1"), "javascript:alert(1)");
    await user.click(screen.getByRole("button", { name: "Save links" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("A link must start with http:// or https://.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the server's message when saving fails, and Cancel puts the list back", async () => {
    stubFetch({ "PATCH /api/projects/p1": { status: 400, body: { error: "a link must be an http or https URL" } } });
    renderLinks({ ...project, links: [{ name: "Website", url: "https://philagent.dev" }] });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit links" }));
    await user.click(screen.getByRole("button", { name: "Save links" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("a link must be an http or https URL");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("link", { name: "Website" })).toBeInTheDocument();
  });
});
