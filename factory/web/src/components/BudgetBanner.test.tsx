import { act, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { reachedSpend, renderRoute, spendResponse, stubFetch } from "../test/utils";
import { BudgetBanner } from "./BudgetBanner";

describe("BudgetBanner", () => {
  it("the banner shows only when a limit is reached and links to Settings", async () => {
    stubFetch({ "GET /api/spend": { body: reachedSpend() } });
    renderRoute(<BudgetBanner />, "/");

    expect(await screen.findByText(/This week's budget \(\$5\.00\) is reached\. Work resumes Monday 00:00, or raise the limit in/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings/budget");
  });

  it("says the 1st for the month limit", async () => {
    const spend = reachedSpend();
    stubFetch({ "GET /api/spend": { body: { ...spend, status: { ...spend.status, reached: { ...spend.status.reached!, limit: "month", limitUsd: 25 } } } } });
    renderRoute(<BudgetBanner />, "/");
    expect(await screen.findByText(/This month's budget \(\$25\.00\) is reached\. Work resumes the 1st 00:00/)).toBeInTheDocument();
  });

  it("shows nothing while no limit is reached, or when the budget can't be reached", async () => {
    const fetchMock = stubFetch({ "GET /api/spend": { body: spendResponse() } });
    const { container, unmount } = renderRoute(<BudgetBanner />, "/");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(container).not.toHaveTextContent("budget");
    unmount();

    stubFetch({ "GET /api/spend": { status: 503, body: { error: "Couldn't reach the budget just now. Try again." } } });
    const failed = renderRoute(<BudgetBanner />, "/");
    await act(async () => {});
    expect(failed.container).not.toHaveTextContent("budget");
  });

  it("polls every 60 seconds and clears when the limit is raised", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let answer = reachedSpend();
    const fetchMock = stubFetch({ "GET /api/spend": () => ({ body: answer }) });
    renderRoute(<BudgetBanner />, "/");
    expect(await screen.findByText(/is reached/)).toBeInTheDocument();

    answer = spendResponse();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(/is reached/)).not.toBeInTheDocument();
  });
});
