import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { BudgetSettings as Budget } from "../api";
import { enter, renderRoute, spendResponse, stubFetch } from "../test/utils";
import { BudgetSettings } from "./BudgetSettings";

const budget: Budget = { weekLimitUsd: 5, monthLimitUsd: 25, thresholds: [40, 60, 80, 90], timezone: "UTC" };

describe("BudgetSettings", () => {
  it("budget screen loads the settings and the spend", async () => {
    stubFetch({
      "GET /api/settings/budget": { body: { budget } },
      "GET /api/spend": { body: spendResponse() },
    });
    renderRoute(<BudgetSettings />, "/settings/budget");

    // Spend against each limit, with the reset time in the setting's timezone.
    const weekLine = (await screen.findByText("This week")).closest("p")!;
    const monthLine = screen.getByText("This month").closest("p")!;
    expect(weekLine).toHaveTextContent("$3.42 of $5.00");
    expect(monthLine).toHaveTextContent("$9.10 of $25.00");
    expect(weekLine).toHaveTextContent("resets Mon 7 Dec 00:00 (UTC)");
    expect(monthLine).toHaveTextContent("resets Fri 1 Jan 00:00 (UTC)");
    expect(screen.getByRole("progressbar", { name: "This week" })).toBeInTheDocument();
    expect(screen.getByText(/can finish a call past the limit, so a period can end slightly over/)).toBeInTheDocument();

    // Where it went: per project with the step split, then by step.
    const project = screen.getByText("householder-app").closest("tr")!;
    expect(within(project).getByText("$8.70")).toBeInTheDocument();
    expect(within(project).getByText(/build \$6\.10/)).toBeInTheDocument();
    expect(screen.getByText(/review_strong \$4\.10/)).toBeInTheDocument();

    // The form holds the saved values.
    expect(screen.getByLabelText("Weekly limit (USD)")).toHaveValue("5.00");
    expect(screen.getByLabelText("Alert at (%)")).toHaveValue("40, 60, 80, 90");
    // (Mantine's Select holds the value in a visible and a hidden input.)
    expect(screen.getAllByDisplayValue("UTC").length).toBeGreaterThan(0);
  });

  // Typing re-renders the whole page on every key, so the edit is a test of its own rather than a tail on the
  // one above: on a busy machine the two together came close to the 5 s test limit.
  it("Save sends the edited values, then shows the server's 400 under the form", async () => {
    let saved: Budget = budget;
    let refuse = false;
    const fetchMock = stubFetch({
      "GET /api/settings/budget": () => ({ body: { budget: saved } }),
      "GET /api/spend": { body: spendResponse() },
      "PUT /api/settings/budget": () => (refuse ? { status: 400, body: { error: "weekLimitUsd: must be at most 10000" } } : { body: { budget: saved } }),
    });
    renderRoute(<BudgetSettings />, "/settings/budget");
    const user = userEvent.setup();

    const weekly = await screen.findByLabelText("Weekly limit (USD)");
    saved = { ...budget, weekLimitUsd: 7.5, thresholds: [50, 90] };
    await user.clear(weekly);
    await enter(user, screen.getByLabelText("Weekly limit (USD)"), "7.5");
    await user.clear(screen.getByLabelText("Alert at (%)"));
    await enter(user, screen.getByLabelText("Alert at (%)"), "50, 90");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
    expect(JSON.parse(String(put[1]?.body))).toEqual({ weekLimitUsd: 7.5, monthLimitUsd: 25, thresholds: [50, 90], timezone: "UTC" });
    expect(await screen.findByText("Saved.")).toBeInTheDocument();

    // The server's 400 text shows under the form.
    refuse = true;
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("weekLimitUsd: must be at most 10000");
    expect(screen.queryByText("Saved.")).not.toBeInTheDocument();
  });

  it("says the budget can't be reached when /api/spend is unavailable, instead of showing $0", async () => {
    stubFetch({
      "GET /api/settings/budget": { body: { budget } },
      "GET /api/spend": { status: 503, body: { error: "Couldn't reach the budget just now. Try again." } },
    });
    renderRoute(<BudgetSettings />, "/settings/budget");
    expect(await screen.findByText("Couldn't reach the budget just now.")).toBeInTheDocument();
    expect(screen.queryByText(/\$0\.00 of/)).not.toBeInTheDocument();
    // The settings still load and can be edited.
    expect(screen.getByLabelText("Weekly limit (USD)")).toHaveValue("5.00");
  });

  it("refuses thresholds that aren't whole percentages before sending", async () => {
    const fetchMock = stubFetch({
      "GET /api/settings/budget": { body: { budget } },
      "GET /api/spend": { body: spendResponse() },
    });
    renderRoute(<BudgetSettings />, "/settings/budget");
    const user = userEvent.setup();
    await user.clear(await screen.findByLabelText("Alert at (%)"));
    await enter(user, screen.getByLabelText("Alert at (%)"), "40, abc");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Alert at: whole percentages separated by commas");
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });
});
