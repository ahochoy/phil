import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSocket, renderRoute, stubFetch } from "../test/utils";
import { ChatPanel } from "./ChatPanel";

const match = {
  externalKey: "ENG-12",
  url: "https://linear.app/acme/issue/ENG-12",
  title: "Dark mode toggle",
  author: "Sam",
  preview: "Add a <b>toggle</b> in settings",
};
const draft = { title: "Add dark mode", body: "Body" };

async function connect() {
  stubFetch({ "POST /api/projects/p1/chats": { status: 201, body: { chat: { id: "c1" } } } });
  vi.stubGlobal("WebSocket", FakeSocket);
  renderRoute(<ChatPanel projectId="p1" />, "/");
  await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
  const socket = FakeSocket.last();
  act(() => socket.open());
  return socket;
}
const receive = (socket: FakeSocket, message: Record<string, unknown>) => act(() => socket.receive(message));

beforeEach(() => FakeSocket.reset());

describe("ChatPanel", () => {
  it("connects same-origin and asks for history first", async () => {
    const socket = await connect();
    expect(socket.url).toBe(`ws://${location.host}/api/projects/p1/chat`);
    expect(socket.sent).toEqual([{ type: "history", chatId: "c1" }]);
  });

  it("appends streamed tokens into one reply", async () => {
    const socket = await connect();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message"), "add dark mode");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(socket.sent.at(-1)).toEqual({ type: "user", chatId: "c1", text: "add dark mode" });

    receive(socket, { type: "token", text: "Sure, " });
    receive(socket, { type: "token", text: "which page?" });
    expect(screen.getAllByTestId("assistant-message")).toHaveLength(1);
    expect(screen.getByTestId("assistant-message")).toHaveTextContent("Sure, which page?");

    receive(socket, { type: "reply", text: "Sure, which page?" });
    expect(screen.getAllByTestId("assistant-message")).toHaveLength(1);
    expect(screen.getByTestId("assistant-message")).toHaveTextContent("Sure, which page?");
  });

  it("message bubbles use theme-aware colours", async () => {
    const socket = await connect();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message"), "add dark mode");
    await user.click(screen.getByRole("button", { name: "Send" }));
    receive(socket, { type: "reply", text: "Sure, which page?" });

    const userBubble = screen.getByTestId("user-message");
    const assistantBubble = screen.getByTestId("assistant-message");
    // The fixed -0 shades are near-white, so light text on them vanishes in dark mode.
    expect(userBubble.getAttribute("style")).not.toMatch(/-0\)/);
    expect(assistantBubble.getAttribute("style")).not.toMatch(/-0\)/);
    expect(userBubble.getAttribute("style")).toContain("--mantine-color-blue-light");
    expect(assistantBubble.getAttribute("style")).toContain("--mantine-color-gray-light");
  });

  it("drops a half-streamed reply when an error arrives, and shows the error", async () => {
    const socket = await connect();
    receive(socket, { type: "token", text: "partial" });
    receive(socket, { type: "error", message: "reply failed, send again" });
    expect(screen.queryByText("partial")).not.toBeInTheDocument();
    expect(screen.getByText("reply failed, send again")).toBeInTheDocument();
  });

  it("shows a confirm card with Use this ticket / File a new one", async () => {
    const socket = await connect();
    receive(socket, { type: "reply", text: "Found one." });
    receive(socket, { type: "confirm", match, draft });

    const card = screen.getByTestId("confirm-card");
    expect(within(card).getByText("ENG-12")).toBeInTheDocument();
    expect(within(card).getByText("Dark mode toggle")).toBeInTheDocument();
    expect(within(card).getByText(/Sam/)).toBeInTheDocument();
    // The preview is plain text: the tag characters show up as typed, nothing becomes an element.
    expect(within(card).getByText("Add a <b>toggle</b> in settings")).toBeInTheDocument();
    expect(card.querySelector("b")).toBeNull();
    expect(within(card).getByRole("link", { name: "ENG-12" })).toHaveAttribute("href", match.url);

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Use this ticket" }));
    expect(socket.sent.at(-1)).toEqual({ type: "confirm", chatId: "c1", choice: "use" });
  });

  it("disables both confirm buttons after one tap, and re-enables them if the card comes back", async () => {
    const socket = await connect();
    receive(socket, { type: "confirm", match, draft });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "File a new one" }));
    expect(screen.getByRole("button", { name: "File a new one" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Use this ticket" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "File a new one" }));
    expect(socket.sent.filter((m) => m.type === "confirm")).toHaveLength(1);

    // A failed filing: the server sends the card again, then an error.
    receive(socket, { type: "confirm", match, draft });
    receive(socket, { type: "error", message: "could not file, tap again" });
    expect(screen.getByRole("button", { name: "File a new one" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Use this ticket" })).toBeEnabled();
    expect(screen.getByText("could not file, tap again")).toBeInTheDocument();
  });

  it("offers only File a new one when there is no match", async () => {
    const socket = await connect();
    receive(socket, { type: "confirm", match: null, draft });
    expect(screen.getByRole("button", { name: "File a new one" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Use this ticket" })).not.toBeInTheDocument();
  });

  it("shows the filed ticket link", async () => {
    const socket = await connect();
    receive(socket, { type: "filed", item: { id: "i9", externalKey: "ENG-30", url: "https://linear.app/acme/issue/ENG-30" } });
    const link = screen.getByRole("link", { name: "ENG-30" });
    expect(link).toHaveAttribute("href", "https://linear.app/acme/issue/ENG-30");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.queryByRole("button", { name: "Use this ticket" })).not.toBeInTheDocument();
  });

  it("does not link a filed ticket whose URL is not http(s)", async () => {
    const socket = await connect();
    receive(socket, { type: "filed", item: { id: "i9", externalKey: "ENG-31", url: "javascript:alert(1)" } });
    expect(screen.queryByRole("link", { name: "ENG-31" })).not.toBeInTheDocument();
    expect(screen.getByText(/ENG-31/)).toBeInTheDocument();
  });

  it("redraws a pending confirm card from history on connect", async () => {
    const socket = await connect();
    receive(socket, {
      type: "history",
      messages: [
        { role: "user", text: "add dark mode" },
        { role: "assistant", text: "Found one." },
      ],
      confirm: { match, draft },
    });
    expect(screen.getByText("add dark mode")).toBeInTheDocument();
    expect(screen.getByText("Found one.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use this ticket" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "File a new one" })).toBeEnabled();
  });

  it("redraws the filed ticket from history on connect", async () => {
    const socket = await connect();
    receive(socket, {
      type: "history",
      messages: [{ role: "user", text: "hi" }],
      filed: { id: "i9", externalKey: "ENG-30", url: "https://linear.app/acme/issue/ENG-30" },
    });
    expect(screen.getByRole("link", { name: "ENG-30" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use this ticket" })).not.toBeInTheDocument();
  });

  it("reconnects with backoff after the socket closes, and asks for history again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const socket = await connect();
    act(() => socket.drop());
    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();
    expect(FakeSocket.instances).toHaveLength(1);

    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(FakeSocket.instances).toHaveLength(2);
    const second = FakeSocket.last();
    // Dropped again before it opened: the wait doubles.
    act(() => second.drop());
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(FakeSocket.instances).toHaveLength(2);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(FakeSocket.instances).toHaveLength(3);

    act(() => FakeSocket.last().open());
    expect(FakeSocket.last().sent).toEqual([{ type: "history", chatId: "c1" }]);
  });
});
