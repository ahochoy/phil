import { act, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { item, renderRoute, stubFetch } from "../test/utils";
import { Queue } from "./Queue";

describe("Queue", () => {
  it("shows each item's ticket key link, state, path, open questions when waiting, and cost", async () => {
    stubFetch({
      "GET /api/projects/p1/items": {
        body: {
          items: [
            item({ id: "i1", externalKey: "ENG-1", title: "Add dark mode", state: "checking", path: "quick" }),
            item({
              id: "i2",
              externalKey: "#7",
              externalUrl: "https://github.com/acme/app/issues/7",
              title: "Fix login",
              state: "waiting",
              path: "high_risk",
              openQuestions: ["Which provider?", "Is SSO in scope?"],
              costUsd: 0.5,
            }),
          ],
        },
      },
    });
    renderRoute(<Queue projectId="p1" />, "/");

    const first = (await screen.findByText("Add dark mode")).closest("tr")!;
    const link = within(first).getByRole("link", { name: "ENG-1" });
    expect(link).toHaveAttribute("href", "https://linear.app/acme/issue/ENG-1");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(within(first).getByText("checking")).toBeInTheDocument();
    expect(within(first).getByText("quick")).toBeInTheDocument();
    expect(within(first).getByText("$0.0123")).toBeInTheDocument();
    expect(within(first).queryByText(/Which provider/)).not.toBeInTheDocument();

    const second = screen.getByText("Fix login").closest("tr")!;
    expect(within(second).getByRole("link", { name: "#7" })).toHaveAttribute("href", "https://github.com/acme/app/issues/7");
    expect(within(second).getByText("waiting")).toBeInTheDocument();
    expect(within(second).getByText("high risk")).toBeInTheDocument();
    expect(within(second).getByText("Which provider?")).toBeInTheDocument();
    expect(within(second).getByText("Is SSO in scope?")).toBeInTheDocument();
    expect(within(second).getByText("$0.5000")).toBeInTheDocument();
  });

  it("marks items that need attention, and only those", async () => {
    stubFetch({
      "GET /api/projects/p1/items": {
        body: {
          items: [
            item({ id: "i1", title: "Judged badly", needsAttention: "check_failed" }),
            item({ id: "i2", title: "Kept failing", needsAttention: "parked" }),
            item({ id: "i3", title: "Fine", needsAttention: null }),
          ],
        },
      },
    });
    renderRoute(<Queue projectId="p1" />, "/");

    const failed = (await screen.findByText("Judged badly")).closest("tr")!;
    expect(within(failed).getByTitle("The last check failed. Say @phil recheck on the ticket to try again.")).toHaveTextContent("needs attention");
    const parked = screen.getByText("Kept failing").closest("tr")!;
    expect(within(parked).getByTitle("Checking failed too many times in a row. Say @phil recheck on the ticket to try again.")).toHaveTextContent(
      "needs attention",
    );
    const fine = screen.getByText("Fine").closest("tr")!;
    expect(within(fine).queryByText("needs attention")).not.toBeInTheDocument();
  });

  it("does not turn an unsafe ticket URL into a link", async () => {
    stubFetch({
      "GET /api/projects/p1/items": {
        body: { items: [item({ externalKey: "ENG-9", externalUrl: "javascript:alert(1)", title: "Odd one" })] },
      },
    });
    renderRoute(<Queue projectId="p1" />, "/");
    const row = (await screen.findByText("Odd one")).closest("tr")!;
    expect(within(row).queryByRole("link", { name: "ENG-9" })).not.toBeInTheDocument();
    expect(within(row).getByText("ENG-9")).toBeInTheDocument();
  });

  it("renders ticket text as text, never as HTML", async () => {
    stubFetch({
      "GET /api/projects/p1/items": { body: { items: [item({ title: "<img src=x onerror=alert(1)>" })] } },
    });
    const { container } = renderRoute(<Queue projectId="p1" />, "/");
    expect(await screen.findByText("<img src=x onerror=alert(1)>")).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
  });

  it("polls every 10 seconds while visible and pauses while hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetchMock = stubFetch({ "GET /api/projects/p1/items": { body: { items: [] } } });
    renderRoute(<Queue projectId="p1" />, "/");
    await screen.findByText(/no items/i);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    visibility.mockRestore();
  });
});
