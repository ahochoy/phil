import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { describe, expect, it } from "vitest";
import type { Project } from "../api";
import { theme } from "../theme";
import { project, stubFetch, type Stub } from "../test/utils";
import { ProjectSearch } from "./ProjectSearch";

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

const PROJECTS: Project[] = [
  { ...project, id: "p1", name: "Householder" },
  { ...project, id: "p2", name: "Mediaplex", status: "paused" },
  { ...project, id: "p3", name: "Hoarder archive", archivedAt: 1 },
];

function renderSearch(route: Stub | (() => Stub) = { body: { projects: PROJECTS } }) {
  const fetch = stubFetch({ "GET /api/projects": route });
  render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter initialEntries={["/"]}>
        <ProjectSearch />
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
  return fetch;
}

describe("ProjectSearch", () => {
  it("each focus reloads the projects: one created or archived since shows up or goes", async () => {
    let projects = PROJECTS;
    const fetch = renderSearch(() => ({ body: { projects } }));
    const user = userEvent.setup();
    const box = await screen.findByRole("combobox", { name: "Search projects" });
    await user.type(box, "ho");
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Householder"]);
    await user.keyboard("{Escape}");
    await user.tab();

    // Meanwhile Householder is archived and Hollyhock is added.
    projects = [{ ...PROJECTS[0], archivedAt: 2 }, PROJECTS[1], { ...project, id: "p4", name: "Hollyhock" }];
    await user.click(box);
    await user.keyboard("ho");
    await waitFor(() => expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Hollyhock"]));
    // Typing doesn't fetch again: one load on mount, then one per focus.
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("a failed first load is tried again on the next focus", async () => {
    let fail = true;
    renderSearch(() => (fail ? { status: 500, body: { error: "down" } } : { body: { projects: PROJECTS } }));
    const user = userEvent.setup();
    const box = await screen.findByRole("combobox", { name: "Search projects" });
    await user.type(box, "ho");
    expect(await screen.findByText("No active project matches")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.tab();

    fail = false;
    await user.click(box);
    await user.keyboard("ho");
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Householder"]);
  });

  it("search finds active projects only and opens the board", async () => {
    renderSearch();
    const user = userEvent.setup();
    const box = await screen.findByRole("combobox", { name: "Search projects" });
    expect(box).toHaveAttribute("aria-expanded", "false");

    // "ho" matches Householder and the archived Hoarder; only the active one is offered.
    await user.type(box, "ho");
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Householder"]);
    expect(box).toHaveAttribute("aria-expanded", "true");
    expect(box).toHaveAttribute("aria-controls", screen.getByRole("listbox").id);

    await user.click(options[0]);
    expect(screen.getByTestId("where")).toHaveTextContent("/projects/p1");
    expect(box).toHaveValue("");
    expect(box).toHaveAttribute("aria-expanded", "false");
  });

  it("paused projects are searchable", async () => {
    renderSearch();
    const user = userEvent.setup();
    await user.type(await screen.findByRole("combobox", { name: "Search projects" }), "media");
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Mediaplex"]);
  });

  it("arrow keys move through the matches, Enter opens the highlighted one", async () => {
    renderSearch();
    const user = userEvent.setup();
    const box = await screen.findByRole("combobox", { name: "Search projects" });
    // "e" is in both names.
    await user.type(box, "e");
    const both = await screen.findAllByRole("option");
    expect(both.map((o) => o.textContent)).toEqual(["Householder", "Mediaplex"]);
    expect(box).toHaveAttribute("aria-activedescendant", both[0].id);

    await user.keyboard("{ArrowDown}");
    expect(box).toHaveAttribute("aria-activedescendant", both[1].id);
    expect(both[1]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(box).toHaveAttribute("aria-activedescendant", both[1].id);

    await user.keyboard("{Enter}");
    expect(screen.getByTestId("where")).toHaveTextContent("/projects/p2");
    expect(box).toHaveValue("");
  });

  it("Escape clears the input and closes the list", async () => {
    renderSearch();
    const user = userEvent.setup();
    const box = await screen.findByRole("combobox", { name: "Search projects" });
    await user.type(box, "house");
    expect(await screen.findByRole("listbox")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(box).toHaveValue("");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("says so when nothing matches", async () => {
    renderSearch();
    const user = userEvent.setup();
    await user.type(await screen.findByRole("combobox", { name: "Search projects" }), "zzz");
    expect(await screen.findByText("No active project matches")).toBeInTheDocument();
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
  });

  it("on a narrow screen an icon button opens the input", async () => {
    renderSearch();
    const user = userEvent.setup();
    const toggle = await screen.findByRole("button", { name: "Open project search" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(screen.getByRole("combobox", { name: "Search projects" })).toHaveFocus();
  });

  it("on a narrow screen Escape closes the input and hands focus back to the icon button", async () => {
    renderSearch();
    const user = userEvent.setup();
    const toggle = await screen.findByRole("button", { name: "Open project search" });
    await user.click(toggle);
    await user.keyboard("ho{Escape}");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveFocus();
  });
});
