import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { TicketStatus, TicketSyncSettings } from "../api";
import { project, renderRoute, stubFetch } from "../test/utils";
import { ProjectForm } from "./ProjectForm";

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

describe("ProjectForm", () => {
  it("the edit page pre-fills Ticket sync from the defaults and saves nothing for it when untouched", async () => {
    const fetchMock = stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      ...ticketSyncStub(),
      "PATCH /api/projects/p1": { body: { project } },
    });
    renderRoute(<ProjectForm />, "/projects/:id/edit", "/projects/p1/edit");
    const user = userEvent.setup();
    expect(await screen.findByDisplayValue("Acme app")).toBeInTheDocument();
    expect(await screen.findByText("Ticket sync — Acme app (Linear)")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Name"), "!");
    expect(screen.getByText("Ticket sync — Acme app (Linear)")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("Phil starts building")).toHaveValue("s-prog"));
    expect(screen.getByLabelText("PR opened")).toHaveValue("s-rev");
    expect(screen.getByLabelText("PR merged")).toHaveValue("s-done");
    const options = [...(screen.getByLabelText("PR opened") as HTMLSelectElement).options].map((o) => o.textContent);
    expect(options).toEqual(["No status change", "Todo", "In Progress", "In Review", "Done"]);
    expect(screen.getByLabelText("Keep as is")).toBeChecked();
    expect(screen.getByLabelText('Add label "phil-failed"')).toBeChecked();
    expect(screen.getByLabelText("Comment with the reason")).toBeChecked();

    await user.click(screen.getByRole("button", { name: "Save project" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    expect(JSON.parse(String(patch[1]?.body)).settings).not.toHaveProperty("ticketSync");
  });

  it("changing PR opened to No status change saves ticketSync with prOpened null", async () => {
    const fetchMock = stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      ...ticketSyncStub(),
      "PATCH /api/projects/p1": { body: { project } },
    });
    renderRoute(<ProjectForm />, "/projects/:id/edit", "/projects/p1/edit");
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByLabelText("PR opened")).toHaveValue("s-rev"));
    await user.selectOptions(screen.getByLabelText("PR opened"), "No status change");
    await user.click(screen.getByLabelText("Return to previous status"));
    await user.click(screen.getByLabelText("Comment with the reason"));
    await user.click(screen.getByRole("button", { name: "Save project" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    expect(JSON.parse(String(patch[1]?.body)).settings.ticketSync).toEqual({
      building: "s-prog",
      prOpened: null,
      prMerged: "s-done",
      onFailure: { status: "previous", label: true, comment: false },
    });
  });

  it("a saved Ticket sync mapping is sent again untouched", async () => {
    const saved = { ...defaults, prMerged: null };
    const existing = { ...project, settings: { ...project.settings, ticketSync: saved } };
    const fetchMock = stubFetch({
      "GET /api/projects": { body: { projects: [existing] } },
      ...ticketSyncStub({ saved: true, settings: saved }),
      "PATCH /api/projects/p1": { body: { project: existing } },
    });
    renderRoute(<ProjectForm />, "/projects/:id/edit", "/projects/p1/edit");
    await waitFor(() => expect(screen.getByLabelText("PR merged")).toHaveValue(""));
    await userEvent.setup().click(screen.getByRole("button", { name: "Save project" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    expect(JSON.parse(String(patch[1]?.body)).settings.ticketSync).toEqual(saved);
  });

  it("a saved status that no longer exists shows as Unknown status (deleted) and can be replaced", async () => {
    const saved = { ...defaults, building: "s-gone" };
    const existing = { ...project, settings: { ...project.settings, ticketSync: saved } };
    const fetchMock = stubFetch({
      "GET /api/projects": { body: { projects: [existing] } },
      ...ticketSyncStub({ saved: true, settings: saved }),
      "PATCH /api/projects/p1": { body: { project: existing } },
    });
    renderRoute(<ProjectForm />, "/projects/:id/edit", "/projects/p1/edit");
    const user = userEvent.setup();
    await waitFor(() => expect(screen.getByLabelText("Phil starts building")).toHaveValue("s-gone"));
    expect(screen.getByRole("option", { name: "Unknown status (deleted)" })).toBeInTheDocument();
    expect(screen.getByLabelText("PR opened").querySelector('option[value="s-gone"]')).toBeNull();

    await user.selectOptions(screen.getByLabelText("Phil starts building"), "In Progress");
    await user.click(screen.getByRole("button", { name: "Save project" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    expect(JSON.parse(String(patch[1]?.body)).settings.ticketSync.building).toBe("s-prog");
  });

  it("a failure loading statuses shows an alert and still saves the rest of the form", async () => {
    const existing = { ...project, settings: { ...project.settings, ticketSync: defaults } };
    const fetchMock = stubFetch({
      "GET /api/projects": { body: { projects: [existing] } },
      "GET /api/projects/p1/ticket-sync": { status: 502, body: { error: "Linear is unreachable" } },
      "PATCH /api/projects/p1": { body: { project: existing } },
    });
    renderRoute(<ProjectForm />, "/projects/:id/edit", "/projects/p1/edit");
    const user = userEvent.setup();
    expect(await screen.findByText(/Couldn't load the ticket statuses: Linear is unreachable/)).toBeInTheDocument();
    expect(screen.getByLabelText("Phil starts building")).toBeDisabled();
    expect(screen.getByLabelText("Keep as is")).toBeDisabled();

    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Renamed");
    await user.click(screen.getByRole("button", { name: "Save project" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    const body = JSON.parse(String(patch[1]?.body));
    expect(body.name).toBe("Renamed");
    expect(body.settings.ticketSync).toEqual(defaults);
  });

  it("the new project page has no Ticket sync section", async () => {
    stubFetch({});
    renderRoute(<ProjectForm />, "/projects/new");
    expect(screen.getByLabelText("Name")).toBeInTheDocument();
    expect(screen.queryByText(/Ticket sync/)).not.toBeInTheDocument();
  });

  it("shows the 409 overlap message", async () => {
    const fetchMock = stubFetch({
      "POST /api/projects": { status: 409, body: { error: "another project already covers this source" } },
    });
    renderRoute(<ProjectForm />, "/projects/new");
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Name"), "Acme");
    await user.type(screen.getByLabelText("Source ref"), "acme/app");
    await user.type(screen.getByLabelText("Repo"), "acme/app");
    await user.click(screen.getByRole("button", { name: "Create project" }));

    expect(await screen.findByText("another project already covers this source")).toBeInTheDocument();
    const [, init] = fetchMock.mock.calls[0];
    expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toMatchObject({ name: "Acme", sourceKind: "github", sourceRef: "acme/app", repo: "acme/app" });
  });

  it("shows validation errors from a 400", async () => {
    stubFetch({ "POST /api/projects": { status: 400, body: { error: "name is required" } } });
    renderRoute(<ProjectForm />, "/projects/new");
    await userEvent.setup().click(screen.getByRole("button", { name: "Create project" }));
    expect(await screen.findByText("name is required")).toBeInTheDocument();
  });

  it("the form saves the action mode and keeps other settings", async () => {
    const withPayloads = { ...project, settings: { ...project.settings, logPayloads: false } };
    const fetchMock = stubFetch({
      "GET /api/projects": { body: { projects: [withPayloads] } },
      ...ticketSyncStub(),
      "PATCH /api/projects/p1": { body: { project: withPayloads } },
    });
    renderRoute(<ProjectForm />, "/projects/:id/edit", "/projects/p1/edit");
    const user = userEvent.setup();
    expect(await screen.findByDisplayValue("Acme app")).toBeInTheDocument();
    expect(screen.getByLabelText("Changes from chat")).toHaveValue("cautious");

    await user.selectOptions(screen.getByLabelText("Changes from chat"), "Trusted: Phil applies and tells me");
    await user.click(screen.getByRole("button", { name: "Save project" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    const body = JSON.parse(String(patch[1]?.body));
    expect(body.settings.actionMode).toBe("trusted");
    expect(body.settings.logPayloads).toBe(false);
  });

  it("project form saves budget and registries", async () => {
    const existing = { ...project, settings: { ...project.settings, buildBudgetUsd: 3, registries: ["go" as const] } };
    const fetchMock = stubFetch({
      "GET /api/projects": { body: { projects: [existing, { ...project, id: "p2" }] } },
      ...ticketSyncStub(),
      "PATCH /api/projects/p1": { body: { project: existing } },
    });
    renderRoute(<ProjectForm />, "/projects/:id/edit", "/projects/p1/edit");
    const user = userEvent.setup();
    expect(await screen.findByDisplayValue("Acme app")).toBeInTheDocument();

    const budget = screen.getByLabelText("Build budget per attempt (USD)");
    expect(budget).toHaveValue(3);
    const registries = screen.getByLabelText("Package registries") as HTMLSelectElement;
    expect([...registries.options].map((o) => o.textContent)).toEqual(["npm", "PyPI", "crates.io", "Go", "RubyGems"]);
    expect([...registries.selectedOptions].map((o) => o.value)).toEqual(["go"]);

    await user.clear(budget);
    await user.type(budget, "8");
    await user.selectOptions(registries, ["npm", "PyPI"]);
    await user.click(screen.getByRole("button", { name: "Save project" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    const body = JSON.parse(String(patch[1]?.body));
    expect(body.settings).toMatchObject({ trace: true, buildBudgetUsd: 8, registries: ["npm", "pypi", "go"] });
  });

  it.each(["", "abc", "0", "-2"])("a build budget of %j is a validation error, not a silent default", async (typed) => {
    const fetchMock = stubFetch({});
    renderRoute(<ProjectForm />, "/projects/new");
    const user = userEvent.setup();
    const budget = screen.getByLabelText("Build budget per attempt (USD)");
    await user.clear(budget);
    if (typed) await user.type(budget, typed);
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a build budget above $0.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a new project's build budget defaults to 5 and is not stored unless changed", async () => {
    const fetchMock = stubFetch({ "POST /api/projects": { status: 400, body: { error: "stop here" } } });
    renderRoute(<ProjectForm />, "/projects/new");
    expect(screen.getByLabelText("Build budget per attempt (USD)")).toHaveValue(5);
    await userEvent.setup().click(screen.getByRole("button", { name: "Create project" }));
    await screen.findByText("stop here");
    const settings = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).settings;
    expect(settings).not.toHaveProperty("buildBudgetUsd");
    expect(settings).not.toHaveProperty("registries");
  });

  it("edits a Linear project: parent ref shown, model overrides sent, status pause is a PATCH", async () => {
    const fetchMock = stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
      ...ticketSyncStub(),
      "PATCH /api/projects/p1": { body: { project: { ...project, name: "Renamed" } } },
    });
    renderRoute(<ProjectForm />, "/projects/:id/edit", "/projects/p1/edit");
    const user = userEvent.setup();
    expect(await screen.findByDisplayValue("Acme app")).toBeInTheDocument();
    expect(screen.getByLabelText("Linear parent ref (team)")).toHaveValue(project.sourceParentRef);
    expect(screen.getByLabelText("Model for readiness")).toHaveValue("model-x");

    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Renamed");
    await user.selectOptions(screen.getByLabelText("Status"), "paused");
    await user.type(screen.getByLabelText("Model for triage"), "model-y");
    await user.click(screen.getByRole("button", { name: "Save project" }));

    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PATCH")).toBe(true));
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")!;
    const body = JSON.parse(String(patch[1]?.body));
    expect(body).toMatchObject({
      name: "Renamed",
      status: "paused",
      sourceKind: "linear",
      sourceParentRef: project.sourceParentRef,
      settings: { trace: true, models: { readiness: "model-x", triage: "model-y" } },
    });
  });
});
