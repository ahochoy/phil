import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MantineProvider } from "@mantine/core";
import { describe, expect, it, vi } from "vitest";
import { stubFetch } from "../test/utils";
import { StopWorkDialog } from "./StopWorkDialog";

const STATUSES = {
  statuses: [
    { id: "s-backlog", name: "Backlog", type: "backlog" },
    { id: "s-doing", name: "In Progress", type: "started" },
    { id: "s-canceled", name: "Canceled", type: "canceled" },
  ],
  defaultStatusId: "s-backlog",
};

function open() {
  const onClose = vi.fn();
  const onStopped = vi.fn();
  render(
    <MantineProvider env="test">
      <StopWorkDialog itemId="i1" itemKey="ENG-1" opened onClose={onClose} onStopped={onStopped} />
    </MantineProvider>,
  );
  return { onClose, onStopped };
}

describe("StopWorkDialog", () => {
  it("opens with the status before Phil started selected", async () => {
    stubFetch({ "GET /api/items/i1/ticket-statuses": { body: STATUSES } });
    open();

    expect(await screen.findByText("Stop work on ENG-1")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("combobox", { name: /Ticket status/ })).toHaveValue("Backlog"));
    expect(screen.getByRole("checkbox", { name: "Keep it in Phil's queue" })).not.toBeChecked();
  });

  it("Stop work is disabled until a reason is typed, then posts reason, status and keepInQueue", async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch({
      "GET /api/items/i1/ticket-statuses": { body: STATUSES },
      "POST /api/items/i1/stop": { body: { ok: true } },
    });
    const { onStopped } = open();

    const stop = await screen.findByRole("button", { name: "Stop work" });
    await waitFor(() => expect(screen.getByRole("combobox", { name: /Ticket status/ })).toHaveValue("Backlog"));
    expect(stop).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: /Reason/ }), "   ");
    expect(stop).toBeDisabled();
    await user.type(screen.getByRole("textbox", { name: /Reason/ }), "Wrong approach");
    await user.click(screen.getByRole("checkbox", { name: "Keep it in Phil's queue" }));
    expect(stop).toBeEnabled();
    await user.click(stop);

    await waitFor(() => expect(onStopped).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(String(post[0])).toBe("/api/items/i1/stop");
    expect(JSON.parse(String(post[1]?.body))).toEqual({ reason: "Wrong approach", statusId: "s-backlog", keepInQueue: true });
  });

  it("a 409 from stop shows its text in the dialog", async () => {
    const user = userEvent.setup();
    stubFetch({
      "GET /api/items/i1/ticket-statuses": { body: STATUSES },
      "POST /api/items/i1/stop": { status: 409, body: { error: "Only an item Phil is working on can be stopped" } },
    });
    const { onStopped } = open();

    await waitFor(() => expect(screen.getByRole("combobox", { name: /Ticket status/ })).toHaveValue("Backlog"));
    await user.type(screen.getByRole("textbox", { name: /Reason/ }), "Enough");
    await user.click(screen.getByRole("button", { name: "Stop work" }));

    expect(await screen.findByText("Only an item Phil is working on can be stopped")).toBeInTheDocument();
    expect(onStopped).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: /Reason/ })).toHaveValue("Enough");
  });

  it("shows why the statuses could not be read and still stops with no status", async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch({
      "GET /api/items/i1/ticket-statuses": { status: 502, body: { error: "Linear is not answering" } },
      "POST /api/items/i1/stop": { body: { ok: true } },
    });
    const { onStopped } = open();

    expect(await screen.findByText("Linear is not answering")).toBeInTheDocument();
    await user.type(screen.getByRole("textbox", { name: /Reason/ }), "Enough");
    await user.click(screen.getByRole("button", { name: "Stop work" }));

    await waitFor(() => expect(onStopped).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(post[1]?.body))).toEqual({ reason: "Enough", statusId: null, keepInQueue: false });
  });

  it("Cancel closes without posting", async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch({ "GET /api/items/i1/ticket-statuses": { body: STATUSES } });
    const { onClose } = open();

    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });
});
