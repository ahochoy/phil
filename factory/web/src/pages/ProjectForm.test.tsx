import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { project, renderRoute, stubFetch } from "../test/utils";
import { ProjectForm } from "./ProjectForm";

describe("ProjectForm", () => {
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

  it("edits a Linear project: parent ref shown, model overrides sent, status pause is a PATCH", async () => {
    const fetchMock = stubFetch({
      "GET /api/projects": { body: { projects: [project] } },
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
