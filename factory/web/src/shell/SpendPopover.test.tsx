import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { BudgetSettings, SpendResponse } from "../api";
import { project, renderRoute, spendResponse, stubFetch } from "../test/utils";
import { SpendPill } from "./SpendPill";

const budget: BudgetSettings = { weekLimitUsd: 5, monthLimitUsd: 25, thresholds: [80, 90], timezone: "UTC" };

function stubShell(spend: SpendResponse = spendResponse(), settings: BudgetSettings = budget) {
  return stubFetch({
    "GET /api/spend": { body: spend },
    "GET /api/settings/budget": { body: { budget: settings } },
    "GET /api/projects": { body: { projects: [project] } },
  });
}

async function openPopover() {
  const user = userEvent.setup();
  const pill = await screen.findByRole("button", { name: /\$9\.10/ });
  await user.click(pill);
  return { user, pill, dialog: await screen.findByRole("dialog") };
}

describe("SpendPill", () => {
  it("the pill shows this month's spend", async () => {
    stubShell();
    renderRoute(<SpendPill />, "/");
    const pill = await screen.findByRole("button", { name: /\$9\.10/ });
    expect(pill).toHaveAttribute("aria-haspopup", "dialog");
    expect(pill).toHaveAttribute("aria-expanded", "false");
  });

  it("the popover shows the month against its limit, the threshold marker, the week and spend by project", async () => {
    stubShell();
    renderRoute(<SpendPill />, "/");
    const { pill, dialog } = await openPopover();
    expect(pill).toHaveAttribute("aria-expanded", "true");

    const month = within(dialog);
    expect(month.getByText("$9.10")).toBeInTheDocument();
    expect(month.getByText("of $25.00 limit")).toBeInTheDocument();
    expect(month.getByTestId("month-fill")).toHaveStyle({ width: "36.4%" });
    expect(month.getByTestId("threshold-marker")).toHaveStyle({ left: "80%" });
    expect(month.getByText("Alert at 80%")).toBeInTheDocument();

    expect(month.getByText("This week")).toBeInTheDocument();
    expect(month.getByText("$3.42 of $5.00")).toBeInTheDocument();

    // The project's current name, from the project list, and its cost.
    expect(await month.findByText("Acme app")).toBeInTheDocument();
    expect(month.getByText("$8.70")).toBeInTheDocument();
    // The step and model breakdown is a compact list under it.
    expect(month.getByText("review strong")).toBeInTheDocument();
    expect(month.getByText("$4.10")).toBeInTheDocument();
  });

  it("a cost with no project shows as Other", async () => {
    const base = spendResponse();
    stubShell({
      ...base,
      month: { ...base.month, byProject: [...base.month.byProject, { projectId: null, name: null, costUsd: 0.4, bySteps: {} }] },
    });
    renderRoute(<SpendPill />, "/");
    const { dialog } = await openPopover();
    expect(await within(dialog).findByText("Other")).toBeInTheDocument();
    expect(within(dialog).getByText("$0.40")).toBeInTheDocument();
  });

  it("there is no System tab", async () => {
    stubShell();
    renderRoute(<SpendPill />, "/");
    const { dialog } = await openPopover();
    expect(within(dialog).queryByRole("tab")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("System")).not.toBeInTheDocument();
  });

  it("Escape closes the popover and focus returns to the pill", async () => {
    stubShell();
    renderRoute(<SpendPill />, "/");
    const { user, pill } = await openPopover();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(pill).toHaveAttribute("aria-expanded", "false");
    expect(pill).toHaveFocus();
  });

  it("an Escape something else already handled leaves the popover open", async () => {
    stubShell();
    renderRoute(<SpendPill />, "/");
    const { user, pill } = await openPopover();
    const handled = (event: KeyboardEvent) => event.preventDefault();
    document.addEventListener("keydown", handled, { capture: true });
    try {
      await user.keyboard("{Escape}");
    } finally {
      document.removeEventListener("keydown", handled, { capture: true });
    }
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(pill).toHaveAttribute("aria-expanded", "true");
  });

  it("a click outside closes the popover", async () => {
    stubShell();
    renderRoute(
      <div>
        <SpendPill />
        <button type="button">Elsewhere</button>
      </div>,
      "/",
    );
    const { user } = await openPopover();
    await user.click(screen.getByRole("button", { name: "Elsewhere" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("no alert threshold means no marker", async () => {
    stubShell(spendResponse(), { ...budget, thresholds: [] });
    renderRoute(<SpendPill />, "/");
    const { dialog } = await openPopover();
    expect(within(dialog).getByTestId("month-fill")).toBeInTheDocument();
    expect(within(dialog).queryByTestId("threshold-marker")).not.toBeInTheDocument();
  });

  it("no monthly limit shows the total with no bar", async () => {
    const base = spendResponse();
    stubShell({ ...base, status: { ...base.status, month: { ...base.status.month, limitUsd: 0 } } });
    renderRoute(<SpendPill />, "/");
    const { dialog } = await openPopover();
    expect(within(dialog).getByText("No monthly limit")).toBeInTheDocument();
    expect(within(dialog).queryByTestId("month-fill")).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId("threshold-marker")).not.toBeInTheDocument();
  });

  it("when spend can't be read the pill says so and the popover shows a short error", async () => {
    stubFetch({
      "GET /api/spend": { status: 503, body: { error: "Couldn't reach the budget just now. Try again." } },
      "GET /api/settings/budget": { body: { budget } },
      "GET /api/projects": { body: { projects: [project] } },
    });
    renderRoute(<SpendPill />, "/");
    const user = userEvent.setup();
    const pill = await screen.findByRole("button", { name: /Spend —/ });
    await user.click(pill);
    expect(await within(await screen.findByRole("dialog")).findByText(/Couldn't read the spend/)).toBeInTheDocument();
  });
});
