import { MantineProvider } from "@mantine/core";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { theme } from "../theme";
import { enter, project, stubFetch } from "../test/utils";
import { AddProjectModal } from "./AddProjectModal";

function renderModal() {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter>
        <AddProjectModal opened onClose={onClose} onCreated={onCreated} />
      </MemoryRouter>
    </MantineProvider>,
  );
  return { onClose, onCreated };
}

const posted = (fetchMock: ReturnType<typeof stubFetch>) => {
  const call = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
  return call ? JSON.parse(String(call[1]?.body)) : undefined;
};

describe("AddProjectModal", () => {
  it("the modal offers Linear and GitHub Issues only", async () => {
    stubFetch({});
    renderModal();
    const source = within(await screen.findByRole("group", { name: "Ticket source" }));
    expect(source.getAllByRole("button")).toHaveLength(2);
    expect(source.getByRole("button", { name: "Linear" })).toBeInTheDocument();
    expect(source.getByRole("button", { name: "GitHub Issues" })).toHaveAttribute("aria-pressed", "true");
    for (const left of [/Trello/, /Monday/, /Jira/, /Connected/i, /connect in settings/i]) {
      expect(screen.queryByText(left)).not.toBeInTheDocument();
    }
  });

  it("the new project page has no Ticket sync section", async () => {
    stubFetch({});
    renderModal();
    expect(await screen.findByLabelText("Name")).toBeInTheDocument();
    expect(screen.queryByText(/Ticket sync/)).not.toBeInTheDocument();
  });

  it("the preview card follows the name and icon", async () => {
    stubFetch({});
    renderModal();
    const user = userEvent.setup();
    const preview = within(await screen.findByRole("complementary", { name: "Preview" }));
    expect(preview.getByText("New project")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Name"), "Phil Console");
    expect(preview.getByText("Phil Console")).toBeInTheDocument();
    expect(preview.getByText(/# Phil Console/)).toBeInTheDocument();
    expect(preview.getByTestId("preview-icon")).toHaveAttribute("data-icon", "pebble");
    await user.click(screen.getByRole("button", { name: "clover" }));
    expect(screen.getByRole("button", { name: "clover" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "pebble" })).toHaveAttribute("aria-pressed", "false");
    expect(preview.getByTestId("preview-icon")).toHaveAttribute("data-icon", "clover");
    expect(preview.getByText("A chat opens for the project")).toBeInTheDocument();
    expect(preview.getByText("Phil reads new tickets with the label")).toBeInTheDocument();
    expect(preview.getByText("The board fills as tickets arrive")).toBeInTheDocument();
  });

  it("shows the 409 overlap message", async () => {
    const fetchMock = stubFetch({
      "POST /api/projects": { status: 409, body: { error: "another project already covers this source" } },
    });
    renderModal();
    const user = userEvent.setup();
    await enter(user, await screen.findByLabelText("Name"), "Acme");
    await enter(user, screen.getByLabelText("Repository issues"), "acme/app");
    await enter(user, screen.getByLabelText("Repository"), "acme/app");
    await user.click(screen.getByRole("button", { name: "Create project" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("another project already covers this source");
    const [, init] = fetchMock.mock.calls[0];
    expect((init?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toMatchObject({ name: "Acme", sourceKind: "github", sourceRef: "acme/app", repo: "acme/app" });
  });

  it("shows validation errors from a 400", async () => {
    stubFetch({ "POST /api/projects": { status: 400, body: { error: "name is required" } } });
    renderModal();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Create project" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("name is required");
  });

  it("a new project sends no build budget or registries, and no parent for GitHub", async () => {
    const fetchMock = stubFetch({ "POST /api/projects": { status: 400, body: { error: "stop here" } } });
    renderModal();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Create project" }));
    await screen.findByText("stop here");
    const body = posted(fetchMock);
    expect(body.settings).not.toHaveProperty("buildBudgetUsd");
    expect(body.settings).not.toHaveProperty("registries");
    expect(body).not.toHaveProperty("sourceParentRef");
    expect(body.status).toBe("active");
  });

  it("a Linear source shows the team fields and sends the parent", async () => {
    const fetchMock = stubFetch({ "POST /api/projects": { body: { project: { ...project, id: "p9" } } } });
    const { onCreated } = renderModal();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Linear" }));
    expect(screen.queryByLabelText("Repository issues")).not.toBeInTheDocument();
    await enter(user, screen.getByLabelText("Name"), "Acme");
    await enter(user, screen.getByLabelText("Repository"), "acme/app");
    await enter(user, screen.getByLabelText("Team or project"), project.sourceRef);
    await enter(user, screen.getByLabelText("Parent team"), project.sourceParentRef!);
    await user.click(screen.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "p9" })));
    expect(posted(fetchMock)).toMatchObject({ sourceKind: "linear", sourceRef: project.sourceRef, sourceParentRef: project.sourceParentRef });
  });

  it("Create sends icon, description, links and instructions as contextMd", async () => {
    const fetchMock = stubFetch({ "POST /api/projects": { body: { project: { ...project, id: "p9" } } } });
    const { onCreated } = renderModal();
    const user = userEvent.setup();
    await enter(user, await screen.findByLabelText("Name"), "Phil Console");
    await enter(user, screen.getByLabelText("Repository"), "acme/console");
    await enter(user, screen.getByLabelText("Repository issues"), "acme/console");
    await enter(user, screen.getByLabelText("Description"), "The web interface.");
    await user.click(screen.getByRole("button", { name: "star" }));
    await enter(user, screen.getByLabelText("Instructions for Phil"), "Run npm test first.");
    await user.click(screen.getByRole("button", { name: "Add a link" }));
    await enter(user, screen.getByLabelText("Link name 1"), "Website");
    await enter(user, screen.getByLabelText("Link URL 1"), "https://philagent.dev");
    await user.click(screen.getByRole("button", { name: "Add a link" }));
    await user.click(screen.getByRole("button", { name: "Add a link" }));
    await enter(user, screen.getByLabelText("Link name 3"), "Spare");
    await user.click(screen.getByRole("button", { name: "Remove link 3" }));
    await user.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(onCreated).toHaveBeenCalled());
    expect(posted(fetchMock)).toMatchObject({
      name: "Phil Console",
      repo: "acme/console",
      icon: "star",
      description: "The web interface.",
      contextMd: "Run npm test first.",
      // The empty second row is left out.
      links: [{ name: "Website", url: "https://philagent.dev" }],
    });
  });

  it("a javascript: link is refused before saving", async () => {
    const fetchMock = stubFetch({});
    renderModal();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a link" }));
    await enter(user, screen.getByLabelText("Link name 1"), "Trick");
    await enter(user, screen.getByLabelText("Link URL 1"), "javascript:alert(1)");
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("A link must start with http:// or https://.");
    expect(screen.getByLabelText("Link URL 1")).toHaveAttribute("aria-invalid", "true");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a link with no name is refused before saving", async () => {
    const fetchMock = stubFetch({});
    renderModal();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a link" }));
    await enter(user, screen.getByLabelText("Link URL 1"), "https://example.com");
    await user.click(screen.getByRole("button", { name: "Create project" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Give each link a name.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("Cancel closes without saving", async () => {
    const fetchMock = stubFetch({});
    const { onClose } = renderModal();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saving shows a busy Create button", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await gate;
        return new Response(JSON.stringify({ project }), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    const { onCreated } = renderModal();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Create project" }));
    expect(screen.getByRole("button", { name: "Creating…" })).toHaveAttribute("aria-busy", "true");
    release();
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
  });
});
