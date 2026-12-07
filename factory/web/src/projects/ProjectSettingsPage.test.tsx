import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import type { Project, TicketStatus, TicketSyncSettings } from "../api";
import type { ProjectContext } from "../pages/ProjectLayout";
import { theme } from "../theme";
import { enter, project, stubFetch } from "../test/utils";
import { ProjectSettingsPage } from "./ProjectSettingsPage";

const statuses: TicketStatus[] = [
  { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-prog", name: "In Progress", type: "started" },
  { id: "s-rev", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" },
];
const defaults: TicketSyncSettings = {
  building: "s-prog",
  prOpened: "s-rev",
  prMerged: "s-done",
  onFailure: { status: "keep", label: true, comment: true },
};
const ticketSyncStub = (over: { saved?: boolean; settings?: TicketSyncSettings } = {}) => ({
  "GET /api/projects/p1/ticket-sync": { body: { statuses, settings: over.settings ?? defaults, saved: over.saved ?? false } },
});

/** The page inside a stand-in for ProjectLayout's outlet, which hands it the project. */
function renderSettings(current: Project = project) {
  const replaceProject = vi.fn();
  const context: ProjectContext = { project: current, items: [], reload: vi.fn(), openChat: vi.fn(), replaceProject, chatReserve: null };
  render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter initialEntries={["/projects/p1/settings"]}>
        <Routes>
          <Route element={<Outlet context={context} />}>
            <Route path="/projects/:id/settings" element={<ProjectSettingsPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
  return { replaceProject };
}

type FetchMock = ReturnType<typeof stubFetch>;
const patched = async (fetchMock: FetchMock) => {
  await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
  const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
  return JSON.parse(String(patch[1]?.body));
};
const save = () => userEvent.setup().click(screen.getByRole("button", { name: "Save project" }));

describe("ProjectSettingsPage", () => {
  it("pre-fills Ticket sync from the defaults and saves nothing for it when untouched", async () => {
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project } } });
    renderSettings();
    const user = userEvent.setup();
    expect(await screen.findByDisplayValue("Acme app")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Ticket sync" })).toBeInTheDocument();
    expect(screen.getByText("How Phil moves tickets in Linear.")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Name"), "!");
    await waitFor(() => expect(screen.getByLabelText("Phil starts building")).toHaveValue("s-prog"));
    expect(screen.getByLabelText("PR opened")).toHaveValue("s-rev");
    expect(screen.getByLabelText("PR merged")).toHaveValue("s-done");
    const options = [...(screen.getByLabelText("PR opened") as HTMLSelectElement).options].map((o) => o.textContent);
    expect(options).toEqual(["No status change", "Todo", "In Progress", "In Review", "Done"]);
    expect(screen.getByLabelText("Keep as is")).toBeChecked();
    expect(screen.getByLabelText('Add label "phil-failed"')).toBeChecked();
    expect(screen.getByLabelText("Comment with the reason")).toBeChecked();

    await save();
    const body = await patched(fetchMock);
    expect(body.name).toBe("Acme app!");
    expect(body.settings).not.toHaveProperty("ticketSync");
  });

  it("a GitHub project names its repository in Ticket sync", async () => {
    const github = { ...project, sourceKind: "github" as const, sourceRef: "acme/app", sourceParentRef: undefined };
    stubFetch(ticketSyncStub());
    renderSettings(github);
    expect(await screen.findByText("How Phil moves tickets in GitHub: acme/app.")).toBeInTheDocument();
    expect(screen.getByLabelText("Repository issues")).toHaveValue("acme/app");
    expect(screen.queryByLabelText("Parent team")).not.toBeInTheDocument();
  });

  it("changing PR opened to No status change saves ticketSync with prOpened null", async () => {
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project } } });
    renderSettings();
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByLabelText("PR opened")).toHaveValue("s-rev"));
    await user.selectOptions(screen.getByLabelText("PR opened"), "No status change");
    await user.click(screen.getByLabelText("Return to previous status"));
    await user.click(screen.getByLabelText("Comment with the reason"));
    await save();

    expect((await patched(fetchMock)).settings.ticketSync).toEqual({
      building: "s-prog",
      prOpened: null,
      prMerged: "s-done",
      onFailure: { status: "previous", label: true, comment: false },
    });
  });

  it("a saved Ticket sync mapping is sent again untouched", async () => {
    const saved = { ...defaults, prMerged: null };
    const existing = { ...project, settings: { ...project.settings, ticketSync: saved } };
    const fetchMock = stubFetch({ ...ticketSyncStub({ saved: true, settings: saved }), "PATCH /api/projects/p1": { body: { project: existing } } });
    renderSettings(existing);
    await waitFor(() => expect(screen.getByLabelText("PR merged")).toHaveValue(""));
    await save();
    expect((await patched(fetchMock)).settings.ticketSync).toEqual(saved);
  });

  it("a saved status that no longer exists shows as Unknown status (deleted) and can be replaced", async () => {
    const saved = { ...defaults, building: "s-gone" };
    const existing = { ...project, settings: { ...project.settings, ticketSync: saved } };
    const fetchMock = stubFetch({ ...ticketSyncStub({ saved: true, settings: saved }), "PATCH /api/projects/p1": { body: { project: existing } } });
    renderSettings(existing);
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByLabelText("Phil starts building")).toHaveValue("s-gone"));
    expect(screen.getByRole("option", { name: "Unknown status (deleted)" })).toBeInTheDocument();
    expect(screen.getByLabelText("PR opened").querySelector('option[value="s-gone"]')).toBeNull();

    await user.selectOptions(screen.getByLabelText("Phil starts building"), "In Progress");
    await save();
    expect((await patched(fetchMock)).settings.ticketSync.building).toBe("s-prog");
  });

  it("a failure loading statuses shows an alert and still saves the rest of the form", async () => {
    const existing = { ...project, settings: { ...project.settings, ticketSync: defaults } };
    const fetchMock = stubFetch({
      "GET /api/projects/p1/ticket-sync": { status: 502, body: { error: "Linear is unreachable" } },
      "PATCH /api/projects/p1": { body: { project: existing } },
    });
    renderSettings(existing);
    const user = userEvent.setup();
    expect(await screen.findByText(/Couldn't load the ticket statuses: Linear is unreachable/)).toBeInTheDocument();
    expect(screen.getByLabelText("Phil starts building")).toBeDisabled();
    expect(screen.getByLabelText("Keep as is")).toBeDisabled();

    await user.clear(screen.getByLabelText("Name"));
    await enter(user, screen.getByLabelText("Name"), "Renamed");
    await save();
    const body = await patched(fetchMock);
    expect(body.name).toBe("Renamed");
    expect(body.settings.ticketSync).toEqual(defaults);
  });

  it("saves the action mode and keeps other settings", async () => {
    const withPayloads = { ...project, settings: { ...project.settings, logPayloads: false } };
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project: withPayloads } } });
    renderSettings(withPayloads);
    const user = userEvent.setup();
    expect(await screen.findByDisplayValue("Acme app")).toBeInTheDocument();
    expect(screen.getByLabelText("Changes from chat")).toHaveValue("cautious");

    await user.selectOptions(screen.getByLabelText("Changes from chat"), "Trusted: Phil applies and tells me");
    await save();
    const body = await patched(fetchMock);
    expect(body.settings.actionMode).toBe("trusted");
    expect(body.settings.logPayloads).toBe(false);
  });

  it("saves budget and registries", async () => {
    const existing = { ...project, settings: { ...project.settings, buildBudgetUsd: 3, registries: ["go" as const] } };
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project: existing } } });
    renderSettings(existing);
    const user = userEvent.setup();
    expect(await screen.findByDisplayValue("Acme app")).toBeInTheDocument();

    const budget = screen.getByLabelText("Build budget per attempt (USD)");
    expect(budget).toHaveValue(3);
    const registries = screen.getByRole("group", { name: "Package registries" });
    const boxes = [...registries.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes.map((box) => box.labels?.[0]?.textContent)).toEqual(["npm", "PyPI", "crates.io", "Go", "RubyGems"]);
    expect(boxes.filter((box) => box.checked).map((box) => box.value)).toEqual(["go"]);

    await user.clear(budget);
    await user.type(budget, "8");
    await user.click(screen.getByLabelText("PyPI"));
    await user.click(screen.getByLabelText("npm"));
    await save();
    expect((await patched(fetchMock)).settings).toMatchObject({ trace: true, buildBudgetUsd: 8, registries: ["npm", "pypi", "go"] });
  });

  it.each(["", "abc", "0", "-2"])("a build budget of %j is a validation error, not a silent default", async (typed) => {
    const fetchMock = stubFetch(ticketSyncStub());
    renderSettings();
    const user = userEvent.setup();
    const budget = await screen.findByLabelText("Build budget per attempt (USD)");
    await user.clear(budget);
    if (typed) await user.type(budget, typed);
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a build budget above $0.");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  });

  it("the default build budget of 5 is not stored unless changed", async () => {
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project } } });
    renderSettings();
    expect(await screen.findByLabelText("Build budget per attempt (USD)")).toHaveValue(5);
    await save();
    const { settings } = await patched(fetchMock);
    expect(settings).not.toHaveProperty("buildBudgetUsd");
    expect(settings).not.toHaveProperty("registries");
  });

  it("edits a Linear project: parent ref shown, model overrides sent, status pause is a PATCH", async () => {
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project: { ...project, name: "Renamed" } } } });
    const { replaceProject } = renderSettings();
    const user = userEvent.setup();
    expect(await screen.findByDisplayValue("Acme app")).toBeInTheDocument();
    expect(screen.getByLabelText("Parent team")).toHaveValue(project.sourceParentRef);
    expect(screen.getByLabelText("Model for readiness")).toHaveValue("model-x");

    await user.clear(screen.getByLabelText("Name"));
    await enter(user, screen.getByLabelText("Name"), "Renamed");
    await user.selectOptions(screen.getByLabelText("Status"), "paused");
    await enter(user, screen.getByLabelText("Model for triage"), "model-y");
    await save();

    expect(await patched(fetchMock)).toMatchObject({
      name: "Renamed",
      status: "paused",
      sourceKind: "linear",
      sourceParentRef: project.sourceParentRef,
      settings: { trace: true, models: { readiness: "model-x", triage: "model-y" } },
    });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
    expect(replaceProject).toHaveBeenCalledWith(expect.objectContaining({ name: "Renamed" }));
  });

  it("saves icon, description, instructions, spec, policy and links", async () => {
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project } } });
    renderSettings({ ...project, links: [{ name: "Docs", url: "https://docs.example.com" }] });
    const user = userEvent.setup();
    expect(await screen.findByLabelText("Link name 1")).toHaveValue("Docs");
    await user.click(screen.getByRole("button", { name: "wave" }));
    await enter(user, screen.getByLabelText("Description"), "Chores and bills.");
    await user.clear(screen.getByLabelText("Instructions for Phil"));
    await enter(user, screen.getByLabelText("Instructions for Phil"), "Use pnpm.");
    await user.type(screen.getByLabelText("Spec"), " more");
    await user.type(screen.getByLabelText("Policy"), " more");
    await user.click(screen.getByRole("button", { name: "Add a link" }));
    await enter(user, screen.getByLabelText("Link name 2"), "Figma");
    await enter(user, screen.getByLabelText("Link URL 2"), "https://figma.com/x");
    await save();
    expect(await patched(fetchMock)).toMatchObject({
      icon: "wave",
      description: "Chores and bills.",
      contextMd: "Use pnpm.",
      specMd: "spec more",
      policyMd: "policy more",
      links: [
        { name: "Docs", url: "https://docs.example.com" },
        { name: "Figma", url: "https://figma.com/x" },
      ],
    });
  });

  it("a javascript: link is refused before saving", async () => {
    const fetchMock = stubFetch(ticketSyncStub());
    renderSettings();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a link" }));
    await enter(user, screen.getByLabelText("Link name 1"), "Trick");
    await enter(user, screen.getByLabelText("Link URL 1"), "javascript:alert(1)");
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent("A link must start with http:// or https://.");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(false);
  });

  it("shows the server's message when saving fails", async () => {
    stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { status: 409, body: { error: "another project already covers this source" } } });
    const { replaceProject } = renderSettings();
    await screen.findByDisplayValue("Acme app");
    await save();
    expect(await screen.findByRole("alert")).toHaveTextContent("another project already covers this source");
    expect(replaceProject).not.toHaveBeenCalled();
  });

  it("Archive is refused while work is in progress", async () => {
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { status: 409, body: { error: "Stop these first: ENG-1" } } });
    const { replaceProject } = renderSettings();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Archive project" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Stop these first: ENG-1");
    expect(await patched(fetchMock)).toEqual({ archived: true });
    expect(replaceProject).not.toHaveBeenCalled();
  });

  it("archiving hands the archived project to the layout", async () => {
    const archived = { ...project, status: "paused" as const, archivedAt: Date.parse("2026-12-06T10:00:00Z") };
    stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project: archived } } });
    const { replaceProject } = renderSettings();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Archive project" }));
    await waitFor(() => expect(replaceProject).toHaveBeenCalledWith(archived));
  });

  it("an archived project offers Unarchive", async () => {
    const archived = { ...project, status: "paused" as const, archivedAt: Date.parse("2026-12-06T10:00:00Z") };
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project: { ...archived, archivedAt: null } } } });
    const { replaceProject } = renderSettings(archived);
    const user = userEvent.setup();
    expect(await screen.findByText("Unarchiving leaves the project paused; resume it here afterwards.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Archive project" })).not.toBeInTheDocument();
    // No way to resume while archived: the status select is left out.
    expect(screen.queryByLabelText("Status")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Unarchive project" }));
    expect(await patched(fetchMock)).toEqual({ archived: false });
    await waitFor(() => expect(replaceProject).toHaveBeenCalledWith(expect.objectContaining({ archivedAt: null })));
  });

  /** A fetch whose PATCH waits until released; the ticket sync answers at once. */
  function gatedPatch(answer: Project) {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        await gate;
        return json({ project: answer });
      }
      return json({ statuses, settings: defaults, saved: false });
    });
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, release };
  }

  it("Archive is disabled while a save is running", async () => {
    const { fetchMock, release } = gatedPatch(project);
    renderSettings();
    await screen.findByDisplayValue("Acme app");
    await save();
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    const archive = screen.getByRole("button", { name: "Archive project" });
    expect(archive).toBeDisabled();
    await userEvent.setup().click(archive);
    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "Archive project" })).toBeEnabled());
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
  });

  it("Save is disabled while archiving is running", async () => {
    const archived = { ...project, status: "paused" as const, archivedAt: Date.parse("2026-12-06T10:00:00Z") };
    const { fetchMock, release } = gatedPatch(archived);
    renderSettings();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Archive project" }));
    expect(screen.getByRole("button", { name: "Archiving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save project" })).toBeDisabled();
    await save();
    release();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save project" })).toBeEnabled());
    const patches = fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(JSON.parse(String(patches[0][1]?.body))).toEqual({ archived: true });
  });

  it("saving an archived project never sends a status", async () => {
    const archived = { ...project, status: "paused" as const, archivedAt: Date.parse("2026-12-06T10:00:00Z") };
    const fetchMock = stubFetch({ ...ticketSyncStub(), "PATCH /api/projects/p1": { body: { project: archived } } });
    renderSettings(archived);
    await screen.findByDisplayValue("Acme app");
    await save();
    expect(await patched(fetchMock)).not.toHaveProperty("status");
  });
});
