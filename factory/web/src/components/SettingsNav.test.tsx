import { MantineProvider } from "@mantine/core";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { theme } from "../theme";
import { SettingsNav } from "./SettingsNav";

function renderNav(current: "budget" | "notifications") {
  render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter>
        <SettingsNav current={current} />
      </MemoryRouter>
    </MantineProvider>,
  );
  return within(screen.getByRole("navigation", { name: "Settings sections" }));
}

describe("SettingsNav", () => {
  it("settings nav has Budget and Notifications only", () => {
    const nav = renderNav("budget");
    expect(nav.getAllByRole("link").map((link) => link.textContent)).toEqual(["Budget", "Notifications"]);
    expect(nav.getByRole("link", { name: "Budget" })).toHaveAttribute("href", "/settings/budget");
    expect(nav.getByRole("link", { name: "Notifications" })).toHaveAttribute("href", "/settings/notifications");
  });

  it("marks the current page", () => {
    const nav = renderNav("notifications");
    expect(nav.getByRole("link", { name: "Notifications" })).toHaveAttribute("aria-current", "page");
    expect(nav.getByRole("link", { name: "Budget" })).not.toHaveAttribute("aria-current");
  });
});
