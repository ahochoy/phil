import { screen, waitFor, within } from "@testing-library/react";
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
});
