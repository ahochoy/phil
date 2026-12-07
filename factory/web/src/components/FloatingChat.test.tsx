import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSocket, project, renderRoute, stubFetch } from "../test/utils";
import { FloatingChat } from "./FloatingChat";

beforeEach(() => FakeSocket.reset());

describe("FloatingChat", () => {
  it("the floating chat button shows waiting questions", () => {
    renderRoute(<FloatingChat project={project} waiting={2} />, "/");
    const button = screen.getByRole("button", { name: /# Acme app/ });
    expect(button).toHaveTextContent("2 questions waiting");
    expect(within(button).getByRole("img", { name: "Needs you" })).toBeInTheDocument();
    expect(button).toHaveAttribute("aria-expanded", "false");
    // The bobbing avatar is a loop, so reduced motion switches it off.
    expect(button.querySelector("img")).toHaveAttribute("data-motion");
  });

  it("one question reads in the singular, and none shows no marker", () => {
    const { rerender } = renderRoute(<FloatingChat project={project} waiting={1} />, "/");
    expect(screen.getByRole("button", { name: /# Acme app/ })).toHaveTextContent("1 question waiting");
    rerender(<FloatingChat project={project} waiting={0} />);
    const button = screen.getByRole("button", { name: /# Acme app/ });
    expect(button).not.toHaveTextContent(/waiting/);
    expect(within(button).queryByRole("img", { name: "Needs you" })).not.toBeInTheDocument();
  });

  it("opens the project chat in a side panel, and closes it again", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    stubFetch({ "POST /api/projects/p1/chats": { status: 201, body: { chat: { id: "c1" } } } });
    renderRoute(<FloatingChat project={project} waiting={0} />, "/");
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: /# Acme app/ }));
    const panel = screen.getByRole("complementary", { name: "Project chat" });
    expect(within(panel).getByRole("heading", { name: "# Acme app" })).toBeInTheDocument();
    await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
    expect(FakeSocket.last().url).toContain("/api/projects/p1/chat");

    await user.click(within(panel).getByRole("button", { name: "Close chat" }));
    expect(screen.queryByRole("complementary", { name: "Project chat" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /# Acme app/ })).toHaveAttribute("aria-expanded", "false");
  });

  // jsdom's window is 1024 × 768: the chat may grow to 716 px wide (70%) and 656 px high (768 − 112).
  it("resizes with the arrow keys on its edge handles, and remembers the size", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    stubFetch({ "POST /api/projects/p1/chats": { status: 201, body: { chat: { id: "c1" } } } });
    localStorage.removeItem("phil.chatSize");
    const { unmount } = renderRoute(<FloatingChat project={project} waiting={0} open onOpenChange={() => {}} />, "/");
    const user = userEvent.setup();
    const panel = screen.getByRole("complementary", { name: "Project chat" });
    const width = screen.getByRole("separator", { name: "Chat width" });
    const height = screen.getByRole("separator", { name: "Chat height" });
    expect(width).toHaveAttribute("aria-valuenow", "420");
    expect(height).toHaveAttribute("aria-valuenow", "656");
    expect(panel.style.getPropertyValue("--chat-w")).toBe("420px");
    expect(panel.style.getPropertyValue("--chat-h")).toBe("");

    width.focus();
    await user.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(width).toHaveAttribute("aria-valuenow", "460");
    height.focus();
    await user.keyboard("{ArrowDown}");
    expect(height).toHaveAttribute("aria-valuenow", "636");
    expect(panel.style.getPropertyValue("--chat-h")).toBe("636px");
    expect(JSON.parse(localStorage.getItem("phil.chatSize")!)).toEqual({ width: 460, height: 636 });

    // A new page starts at the stored size.
    unmount();
    renderRoute(<FloatingChat project={project} waiting={0} open onOpenChange={() => {}} />, "/");
    expect(screen.getByRole("separator", { name: "Chat width" })).toHaveAttribute("aria-valuenow", "460");

    // Double-click goes back to the default, and growing past the limits stops at them.
    await user.dblClick(screen.getByRole("separator", { name: "Chat width" }));
    expect(screen.getByRole("separator", { name: "Chat width" })).toHaveAttribute("aria-valuenow", "420");
    expect(JSON.parse(localStorage.getItem("phil.chatSize")!)).toEqual({ width: 420, height: null });
    screen.getByRole("separator", { name: "Chat height" }).focus();
    await user.keyboard("{ArrowUp}");
    expect(screen.getByRole("separator", { name: "Chat height" })).toHaveAttribute("aria-valuenow", "656");
    expect(JSON.parse(localStorage.getItem("phil.chatSize")!).height).toBeNull();
    screen.getByRole("separator", { name: "Chat width" }).focus();
    await user.keyboard("{ArrowRight>5/}");
    expect(screen.getByRole("separator", { name: "Chat width" })).toHaveAttribute("aria-valuenow", "340");
  });

  it("resizes by dragging the left edge", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    stubFetch({ "POST /api/projects/p1/chats": { status: 201, body: { chat: { id: "c1" } } } });
    localStorage.removeItem("phil.chatSize");
    renderRoute(<FloatingChat project={project} waiting={0} open onOpenChange={() => {}} />, "/");
    const width = screen.getByRole("separator", { name: "Chat width" });
    fireEvent.pointerDown(width, { button: 0, clientX: 600, clientY: 300 });
    fireEvent.pointerMove(window, { clientX: 500, clientY: 300 });
    expect(width).toHaveAttribute("aria-valuenow", "520");
    fireEvent.pointerUp(window);
    expect(JSON.parse(localStorage.getItem("phil.chatSize")!)).toEqual({ width: 520, height: null });
  });
});
