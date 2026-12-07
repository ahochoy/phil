import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type AttachmentRef } from "../api";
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

  it("follows new lines only while the reader is at the bottom", async () => {
    const socket = await connect();
    const log = screen.getByTestId("chat-log");
    // jsdom has no layout: give the log a fixed size with 800 px to scroll.
    Object.defineProperty(log, "scrollHeight", { configurable: true, value: 1000 });
    Object.defineProperty(log, "clientHeight", { configurable: true, value: 200 });
    const scrollTo = (top: number) => {
      log.scrollTop = top;
      fireEvent.scroll(log);
    };

    // At the bottom, a streamed token keeps the newest line in view.
    scrollTo(800);
    receive(socket, { type: "token", text: "Sure, " });
    expect(log.scrollTop).toBe(1000);

    // Scrolled up to read back, it stays put while the reply streams in.
    scrollTo(100);
    receive(socket, { type: "token", text: "which page?" });
    receive(socket, { type: "reply", text: "Sure, which page?" });
    expect(log.scrollTop).toBe(100);

    // Sending a message goes back to the bottom.
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message"), "the settings page");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(log.scrollTop).toBe(1000);
  });

  it("Phil's messages carry his avatar and no bubble; yours are bubbles", async () => {
    const socket = await connect();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message"), "add dark mode");
    await user.click(screen.getByRole("button", { name: "Send" }));
    receive(socket, { type: "reply", text: "Sure, which page?" });

    const userBubble = screen.getByTestId("user-message");
    const assistantMessage = screen.getByTestId("assistant-message");
    expect(userBubble).toHaveAttribute("data-bubble");
    expect(userBubble.querySelector("img")).toBeNull();
    expect(assistantMessage).not.toHaveAttribute("data-bubble");
    expect(assistantMessage.querySelector("img")).not.toBeNull();
  });

  it("shows the thinking wave while Phil works on a reply", async () => {
    const socket = await connect();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message"), "add dark mode");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByTestId("chat-thinking")).toHaveTextContent("Thinking");
    receive(socket, { type: "status", text: "Reading the backlog…" });
    expect(screen.getByTestId("chat-thinking")).toHaveTextContent("Reading the backlog…");
    receive(socket, { type: "reply", text: "Here it is." });
    expect(screen.queryByTestId("chat-thinking")).not.toBeInTheDocument();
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

  it("status line shows while a tool runs and clears on reply", async () => {
    const socket = await connect();
    receive(socket, { type: "token", text: "Let me look" });
    receive(socket, { type: "status", text: "Reading the backlog…" });
    expect(screen.getByTestId("chat-status")).toHaveTextContent("Reading the backlog…");
    // The tokens so far were a preamble, so the half reply is gone.
    expect(screen.queryByText("Let me look")).not.toBeInTheDocument();

    receive(socket, { type: "reply", text: "Here it is." });
    expect(screen.queryByTestId("chat-status")).not.toBeInTheDocument();

    receive(socket, { type: "status", text: "Reading the code…" });
    receive(socket, { type: "error", message: "failed" });
    expect(screen.queryByTestId("chat-status")).not.toBeInTheDocument();

    receive(socket, { type: "status", text: "Searching…" });
    receive(socket, { type: "confirm", match: null, draft });
    expect(screen.queryByTestId("chat-status")).not.toBeInTheDocument();
  });

  const pendingRow = {
    id: "r1",
    kind: "update",
    externalId: "x1",
    externalKey: "HHA-4",
    title: "Fix login",
    field: "priority",
    from: "medium",
    to: "high",
    status: "pending",
    error: null,
  };

  it("pending changes card applies on tap", async () => {
    const socket = await connect();
    receive(socket, { type: "changes", mode: "pending", rows: [pendingRow] });
    const card = screen.getByTestId("changes-card");
    expect(within(card).getByText("HHA-4")).toBeInTheDocument();
    expect(within(card).getByText("Fix login")).toBeInTheDocument();
    expect(within(card).getByText("priority")).toBeInTheDocument();
    expect(within(card).getByText("medium → high")).toBeInTheDocument();
    expect(within(card).getByText("Pending")).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(within(card).getByRole("button", { name: "Apply" }));
    expect(socket.sent.at(-1)).toEqual({ type: "changes", chatId: "c1", action: "apply", ids: ["r1"] });
    expect(within(card).getByRole("button", { name: "Apply" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Cancel" })).toBeDisabled();

    receive(socket, { type: "changes", mode: "done", rows: [{ ...pendingRow, status: "applied" }] });
    const done = screen.getByTestId("changes-card");
    expect(within(done).getByText("Applied")).toBeInTheDocument();
    expect(within(done).queryByRole("button", { name: "Apply" })).not.toBeInTheDocument();
    expect(within(done).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
  });

  it("a change row links its ticket key to the row's url, and a row without one shows the key as text", async () => {
    const socket = await connect();
    receive(socket, {
      type: "changes",
      mode: "pending",
      rows: [
        { ...pendingRow, url: "https://linear.app/acme/issue/HHA-4" },
        { ...pendingRow, id: "r2", externalKey: "HHA-5", url: null },
        { ...pendingRow, id: "r3", externalKey: "HHA-6", url: "javascript:alert(1)" },
      ],
    });
    const card = screen.getByTestId("changes-card");
    expect(within(card).getByRole("link", { name: "HHA-4" })).toHaveAttribute("href", "https://linear.app/acme/issue/HHA-4");
    expect(within(card).getByText("HHA-5")).toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: "HHA-5" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: "HHA-6" })).not.toBeInTheDocument();
  });

  it("a PR row shows PR #N linked to the PR, not the ticket key, and the instruction", async () => {
    const socket = await connect();
    receive(socket, {
      type: "changes",
      mode: "pending",
      rows: [
        {
          ...pendingRow,
          kind: "revise_pr",
          url: "https://github.com/acme/shop/pull/7",
          field: "revision",
          from: null,
          to: "Fix the lint errors in checkout.ts.",
        },
      ],
    });
    const card = screen.getByTestId("changes-card");
    expect(within(card).getByRole("link", { name: "PR #7" })).toHaveAttribute("href", "https://github.com/acme/shop/pull/7");
    expect(within(card).queryByText("HHA-4")).not.toBeInTheDocument();
    expect(within(card).getByText("Fix the lint errors in checkout.ts.")).toBeInTheDocument();
    expect(within(card).queryByText(/none →/)).not.toBeInTheDocument();
  });

  it("a rerun row shows PR #N linked to the PR", async () => {
    const socket = await connect();
    receive(socket, {
      type: "changes",
      mode: "pending",
      rows: [{ ...pendingRow, kind: "rerun_checks", url: "https://github.com/acme/shop/pull/12", field: "CI", from: "test", to: "rerun failed" }],
    });
    const card = screen.getByTestId("changes-card");
    expect(within(card).getByRole("link", { name: "PR #12" })).toHaveAttribute("href", "https://github.com/acme/shop/pull/12");
    expect(within(card).getByText("test → rerun failed")).toBeInTheDocument();
  });

  it("a background report for this chat shows as Phil's line without ending the turn under way; one for another chat doesn't show", async () => {
    const socket = await connect();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message"), "how's the revision going?");
    await user.click(screen.getByRole("button", { name: "Send" }));

    receive(socket, { type: "reply", chatId: "other-chat", text: "Not for you." });
    receive(socket, { type: "reply", chatId: "c1", text: "Pushed `ccccccc` to PR #7: Fixed it. CI will rerun." });
    expect(screen.queryByText("Not for you.")).not.toBeInTheDocument();
    expect(screen.getByTestId("assistant-message")).toHaveTextContent("Pushed ccccccc to PR #7: Fixed it. CI will rerun.");
    // The turn the user started is still under way.
    expect(screen.getByTestId("chat-thinking")).toBeInTheDocument();
  });

  it("Cancel sends the cancel action", async () => {
    const socket = await connect();
    receive(socket, { type: "changes", mode: "pending", rows: [pendingRow] });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(socket.sent.at(-1)).toEqual({ type: "changes", chatId: "c1", action: "cancel", ids: ["r1"] });
  });

  it("Apply and Cancel carry the ids of the card's waiting rows only", async () => {
    const socket = await connect();
    receive(socket, {
      type: "changes",
      mode: "pending",
      rows: [
        pendingRow,
        { ...pendingRow, id: "r2", status: "failed", error: "Linear said no" },
        { ...pendingRow, id: "r3", status: "applied" },
      ],
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(socket.sent.at(-1)).toEqual({ type: "changes", chatId: "c1", action: "apply", ids: ["r1", "r2"] });
    receive(socket, { type: "error", message: "could not apply" });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(socket.sent.at(-1)).toEqual({ type: "changes", chatId: "c1", action: "cancel", ids: ["r1", "r2"] });
  });

  it("Apply and Cancel are disabled while a turn runs", async () => {
    const socket = await connect();
    const user = userEvent.setup();
    receive(socket, { type: "changes", mode: "pending", rows: [pendingRow] });
    await user.type(screen.getByLabelText("Message"), "and raise HHA-5 too");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    const sent = socket.sent.length;
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(socket.sent).toHaveLength(sent);

    receive(socket, { type: "changes", mode: "pending", rows: [pendingRow, { ...pendingRow, id: "r5", externalKey: "HHA-5" }] });
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    receive(socket, { type: "reply", text: "HHA-5 waits for you too." });
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(socket.sent.at(-1)).toEqual({ type: "changes", chatId: "c1", action: "apply", ids: ["r1", "r5"] });
  });

  it("re-enables Apply after an error, and a changes or filed message clears the status line", async () => {
    const socket = await connect();
    receive(socket, { type: "changes", mode: "pending", rows: [pendingRow] });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    receive(socket, { type: "error", message: "could not apply" });
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();

    receive(socket, { type: "status", text: "Applying…" });
    receive(socket, { type: "changes", mode: "pending", rows: [pendingRow] });
    expect(screen.queryByTestId("chat-status")).not.toBeInTheDocument();
    receive(socket, { type: "status", text: "Filing…" });
    receive(socket, { type: "filed", item: { id: "i9", externalKey: "ENG-30", url: "https://linear.app/acme/issue/ENG-30" } });
    expect(screen.queryByTestId("chat-status")).not.toBeInTheDocument();
  });

  it("hides a done card with no rows", async () => {
    const socket = await connect();
    receive(socket, { type: "changes", mode: "pending", rows: [pendingRow] });
    receive(socket, { type: "changes", mode: "done", rows: [] });
    expect(screen.queryByTestId("changes-card")).not.toBeInTheDocument();
  });

  it("failed rows show their error and keep Apply", async () => {
    const socket = await connect();
    receive(socket, {
      type: "changes",
      mode: "pending",
      rows: [
        { ...pendingRow, status: "failed", error: "Linear said no" },
        { ...pendingRow, id: "r2", field: "label phil", from: "off", to: "on", status: "applied" },
      ],
    });
    const card = screen.getByTestId("changes-card");
    expect(within(card).getByText("Failed")).toBeInTheDocument();
    expect(within(card).getByText("Linear said no")).toBeInTheDocument();
    expect(within(card).getByText("off → on")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Apply" })).toBeEnabled();
  });

  it("keeps a pending changes card when sending a message but clears a done one", async () => {
    const socket = await connect();
    const user = userEvent.setup();
    receive(socket, { type: "changes", mode: "pending", rows: [pendingRow] });
    await user.type(screen.getByLabelText("Message"), "one more thing");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.getByTestId("changes-card")).toBeInTheDocument();

    receive(socket, { type: "reply", text: "ok" });
    receive(socket, { type: "changes", mode: "done", rows: [{ ...pendingRow, status: "applied" }] });
    await user.type(screen.getByLabelText("Message"), "thanks");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.queryByTestId("changes-card")).not.toBeInTheDocument();
  });

  it("can keep chatting after a ticket is filed", async () => {
    const socket = await connect();
    receive(socket, { type: "filed", item: { id: "i9", externalKey: "ENG-30", url: "https://linear.app/acme/issue/ENG-30" } });
    expect(screen.getByText(/is with Phil/)).toBeInTheDocument();
    expect(screen.queryByText(/Start a new chat/)).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message"), "also, what is in the backlog?");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(socket.sent.at(-1)).toEqual({ type: "user", chatId: "c1", text: "also, what is in the backlog?" });
  });

  it("history restores a pending changes card, and shows confirm and changes together", async () => {
    const socket = await connect();
    receive(socket, {
      type: "history",
      messages: [{ role: "user", text: "raise it" }],
      confirm: { match: null, draft },
      changes: { mode: "pending", rows: [pendingRow] },
    });
    expect(screen.getByTestId("changes-card")).toBeInTheDocument();
    expect(screen.getByTestId("confirm-card")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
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

describe("ChatPanel attachments", () => {
  afterEach(() => vi.restoreAllMocks());
  const ref = (over: Partial<AttachmentRef> = {}): AttachmentRef => ({
    id: "att1",
    name: "build.log",
    kind: "text",
    mime: "text/plain",
    size: 188_416,
    lines: 2431,
    ...over,
  });
  const attachButton = () => screen.getByRole("button", { name: "Attach a file" });
  const fileInput = () => screen.getByLabelText("Files to attach") as HTMLInputElement;

  it("uploads a chosen file and shows a chip with its name", async () => {
    const upload = vi.spyOn(api, "uploadAttachment").mockResolvedValue(ref());
    await connect();
    const file = new File(["hello"], "build.log", { type: "text/plain" });
    await userEvent.upload(fileInput(), file);
    expect(upload).toHaveBeenCalledWith("p1", file, "build.log");
    expect(await screen.findByText("build.log")).toBeInTheDocument();
    expect(attachButton()).toBeInTheDocument();
  });

  it("disables Send while an upload is pending", async () => {
    let finish: (a: AttachmentRef) => void = () => {};
    vi.spyOn(api, "uploadAttachment").mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await connect();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Message"), "see this");
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    await user.upload(fileInput(), new File(["x"], "a.txt", { type: "text/plain" }));
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await act(async () => finish(ref({ name: "a.txt" })));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send" })).toBeEnabled());
  });

  it("shows the server's message on a refused upload and lets the chip be removed", async () => {
    vi.spyOn(api, "uploadAttachment").mockRejectedValue(new ApiError(413, "That file is too large."));
    await connect();
    await userEvent.upload(fileInput(), new File(["x"], "big.bin"));
    expect(await screen.findByRole("alert")).toHaveTextContent("That file is too large.");
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.queryByText("big.bin")).not.toBeInTheDocument();
  });

  it("sends the ready chips' ids with the message and clears them", async () => {
    vi.spyOn(api, "uploadAttachment").mockResolvedValue(ref());
    const socket = await connect();
    const user = userEvent.setup();
    await user.upload(fileInput(), new File(["x"], "build.log"));
    await screen.findByText("build.log");
    await user.type(screen.getByLabelText("Message"), "why did it fail");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(socket.sent.at(-1)).toEqual({ type: "user", chatId: "c1", text: "why did it fail", attachments: ["att1"] });
    // The chip left the composer; only the sent message's own attachment line remains.
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });

  it("can send attachments with no text", async () => {
    vi.spyOn(api, "uploadAttachment").mockResolvedValue(ref());
    const socket = await connect();
    const user = userEvent.setup();
    await user.upload(fileInput(), new File(["x"], "build.log"));
    await screen.findByText("build.log");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(socket.sent.at(-1)).toEqual({ type: "user", chatId: "c1", text: "", attachments: ["att1"] });
  });

  it("allows at most five pending chips", async () => {
    vi.spyOn(api, "uploadAttachment").mockImplementation(async (_p, _f, name) => ref({ id: name, name }));
    await connect();
    const files = Array.from({ length: 6 }, (_, i) => new File(["x"], `f${i}.txt`, { type: "text/plain" }));
    await userEvent.upload(fileInput(), files);
    expect(await screen.findByText("f4.txt")).toBeInTheDocument();
    expect(screen.queryByText("f5.txt")).not.toBeInTheDocument();
    expect(attachButton()).toBeDisabled();
    expect(screen.getByText("You can attach up to 5 files per message.")).toBeInTheDocument();
  });

  it("turns a paste of more than 4,000 characters into a file", async () => {
    const upload = vi.spyOn(api, "uploadAttachment").mockResolvedValue(ref({ name: "pasted-text-1.txt" }));
    await connect();
    const box = screen.getByLabelText("Message");
    const long = "a".repeat(4001);
    const proceeded = fireEvent.paste(box, { clipboardData: { getData: () => long, files: [] } });
    expect(proceeded).toBe(false);
    expect(box).toHaveValue("");
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    const [, blob, name] = upload.mock.calls[0];
    expect(name).toBe("pasted-text-1.txt");
    expect(await (blob as Blob).text()).toBe(long);
  });

  it("leaves a paste of 3,999 characters alone", async () => {
    const upload = vi.spyOn(api, "uploadAttachment");
    await connect();
    const box = screen.getByLabelText("Message");
    const proceeded = fireEvent.paste(box, { clipboardData: { getData: () => "a".repeat(3999), files: [] } });
    expect(proceeded).toBe(true);
    expect(upload).not.toHaveBeenCalled();
  });

  it("pastes short text normally when the clipboard also holds an image preview", async () => {
    const upload = vi.spyOn(api, "uploadAttachment");
    await connect();
    const image = new File(["png"], "preview.png", { type: "image/png" });
    const proceeded = fireEvent.paste(screen.getByLabelText("Message"), { clipboardData: { getData: () => "a1\tb2", files: [image] } });
    expect(proceeded).toBe(true);
    expect(upload).not.toHaveBeenCalled();
  });

  it("turns long text into a file, not the image preview, when both are on the clipboard", async () => {
    const upload = vi.spyOn(api, "uploadAttachment").mockResolvedValue(ref({ name: "pasted-text-1.txt" }));
    await connect();
    const image = new File(["png"], "preview.png", { type: "image/png" });
    const long = "b".repeat(4001);
    const proceeded = fireEvent.paste(screen.getByLabelText("Message"), { clipboardData: { getData: () => long, files: [image] } });
    expect(proceeded).toBe(false);
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(upload.mock.calls[0][2]).toBe("pasted-text-1.txt");
  });

  it("does not intercept a long paste at the five-file cap, and does not spend a paste number", async () => {
    const upload = vi.spyOn(api, "uploadAttachment").mockImplementation(async (_p, _f, name) => ref({ id: name, name }));
    await connect();
    const files = Array.from({ length: 5 }, (_, i) => new File(["x"], `f${i}.txt`, { type: "text/plain" }));
    await userEvent.upload(fileInput(), files);
    await screen.findByText("f4.txt");
    const box = screen.getByLabelText("Message");
    const proceeded = fireEvent.paste(box, { clipboardData: { getData: () => "a".repeat(4001), files: [] } });
    expect(proceeded).toBe(true);
    expect(upload).toHaveBeenCalledTimes(5);
    // Freeing a slot, the next long paste is the first pasted file.
    await userEvent.click(screen.getAllByRole("button", { name: "Remove" })[0]);
    fireEvent.paste(box, { clipboardData: { getData: () => "a".repeat(4001), files: [] } });
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(6));
    expect(upload.mock.calls[5][2]).toBe("pasted-text-1.txt");
  });

  it("uploads an image pasted from the clipboard", async () => {
    const upload = vi.spyOn(api, "uploadAttachment").mockResolvedValue(ref({ name: "shot.png", kind: "image", mime: "image/png", lines: null }));
    await connect();
    const image = new File(["png"], "shot.png", { type: "image/png" });
    fireEvent.paste(screen.getByLabelText("Message"), { clipboardData: { getData: () => "", files: [image] } });
    await waitFor(() => expect(upload).toHaveBeenCalledWith("p1", image, "shot.png"));
  });

  it("uploads a file dropped on the panel and highlights the drop target while dragging", async () => {
    const upload = vi.spyOn(api, "uploadAttachment").mockResolvedValue(ref());
    await connect();
    const panel = screen.getByTestId("chat-panel");
    fireEvent.dragEnter(panel, { dataTransfer: { types: ["Files"], files: [] } });
    expect(panel).toHaveAttribute("data-dragging", "true");
    const file = new File(["x"], "build.log", { type: "text/plain" });
    fireEvent.drop(panel, { dataTransfer: { types: ["Files"], files: [file] } });
    expect(panel).not.toHaveAttribute("data-dragging");
    await waitFor(() => expect(upload).toHaveBeenCalledWith("p1", file, "build.log"));
  });

  it("shows an image attachment from history as a thumbnail link", async () => {
    const socket = await connect();
    receive(socket, {
      type: "history",
      messages: [{ role: "user", text: "look", attachments: [ref({ id: "img1", name: "shot.png", kind: "image", mime: "image/png", lines: null })] }],
    });
    const img = within(screen.getByTestId("user-message")).getByRole("img", { name: "shot.png" });
    expect(img).toHaveAttribute("src", "/api/attachments/img1");
    expect(img.closest("a")).toHaveAttribute("target", "_blank");
  });

  it("shows a text attachment from history as a chip with its line count", async () => {
    const socket = await connect();
    receive(socket, { type: "history", messages: [{ role: "user", text: "", attachments: [ref()] }] });
    const link = within(screen.getByTestId("user-message")).getByRole("link", { name: /build\.log/ });
    expect(link).toHaveAttribute("href", "/api/attachments/att1");
    expect(link).toHaveTextContent("2,431 lines");
  });
});

describe("api.uploadAttachment", () => {
  it("posts the raw body with an encoded filename and returns the attachment", async () => {
    const fetchMock = stubFetch({ "POST /api/projects/p%201/attachments": { status: 201, body: { attachment: { id: "a", name: "é.log" } } } });
    const blob = new Blob(["x"]);
    const result = await api.uploadAttachment("p 1", blob, "é.log");
    expect(result).toEqual({ id: "a", name: "é.log" });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.body).toBe(blob);
    expect(init.credentials).toBe("same-origin");
    expect(init.headers).toEqual({ "X-Filename": encodeURIComponent("é.log") });
  });

  it("throws an ApiError carrying the server's message", async () => {
    stubFetch({ "POST /api/projects/p1/attachments": { status: 415, body: { error: "That kind of file isn't supported." } } });
    await expect(api.uploadAttachment("p1", new Blob(["x"]), "a.bin")).rejects.toMatchObject({
      status: 415,
      message: "That kind of file isn't supported.",
    });
  });
});
