import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { NotificationLog, NotificationSettings as Settings } from "../api";
import { renderRoute, stubFetch } from "../test/utils";
import { NotificationSettings } from "./NotificationSettings";

const settings: Settings = {
  enabled: true,
  email: "andrew@example.com",
  events: { budget_threshold: true, budget_reached: true, needs_you: true, pr_opened: true, build_failed: true, ticket_sync_failed: true },
};

function log(id: string, subject: string, status: NotificationLog["status"], over: Partial<NotificationLog> = {}): NotificationLog {
  return { id, key: id, kind: "pr_opened", subject, status, attempts: 1, error: null, createdAt: Date.parse("2026-12-03T21:14:00Z"), sentAt: null, ...over };
}

describe("NotificationSettings", () => {
  it("notifications screen saves switches and sends a test email", async () => {
    const fetchMock = stubFetch({
      "GET /api/settings/notifications": { body: { notifications: settings } },
      "GET /api/notifications?limit=20": {
        body: {
          notifications: [
            log("n1", "Budget: this week at 80% ($4.00 of $5.00)", "sent"),
            log("n2", "PR opened: HHA-137", "pending"),
            log("n3", "Build failed: HHA-9", "failed", { error: "mailbox full" }),
          ],
        },
      },
      "PUT /api/settings/notifications": { body: { notifications: { ...settings, events: { ...settings.events, pr_opened: false } } } },
      "POST /api/settings/notifications/test": { body: { ok: true } },
    });
    renderRoute(<NotificationSettings />, "/settings/notifications");
    const user = userEvent.setup();

    expect(await screen.findByLabelText("Email to")).toHaveValue("andrew@example.com");
    expect(screen.getByRole("checkbox", { name: "Email me" })).toBeChecked();
    for (const name of ["Budget thresholds crossed", "Budget limit reached", "A build needs me", "A pull request was opened", "A build failed", "Ticket sync failed"]) {
      expect(screen.getByRole("checkbox", { name })).toBeChecked();
    }

    // Recent: subject and status for all three statuses.
    const sent = screen.getByText("Budget: this week at 80% ($4.00 of $5.00)").closest("tr")!;
    expect(within(sent).getByText("Sent")).toBeInTheDocument();
    // The time reads the same in every locale ("3 Dec 2026 21:14" in UTC).
    expect(sent).toHaveTextContent(/\d{1,2} Dec 2026 \d{2}:\d{2}/);
    expect(within(screen.getByText("PR opened: HHA-137").closest("tr")!).getByText("Pending")).toBeInTheDocument();
    const failed = screen.getByText("Build failed: HHA-9").closest("tr")!;
    expect(within(failed).getByText("Failed")).toBeInTheDocument();
    expect(failed).toHaveTextContent("mailbox full");

    // Save sends the switches.
    await user.click(screen.getByRole("checkbox", { name: "A pull request was opened" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT")!;
    expect(JSON.parse(String(put[1]?.body))).toEqual({ ...settings, events: { ...settings.events, pr_opened: false } });
    expect(await screen.findByText("Saved.")).toBeInTheDocument();

    // The test email says it was sent.
    await user.click(screen.getByRole("button", { name: "Send test email" }));
    expect(await screen.findByText("Test email sent.")).toBeInTheDocument();
  });

  it("shows why a test email wasn't sent, and a 400 on save", async () => {
    stubFetch({
      "GET /api/settings/notifications": { body: { notifications: settings } },
      "GET /api/notifications?limit=20": { body: { notifications: [] } },
      "POST /api/settings/notifications/test": { body: { ok: false, error: "sender not verified" } },
      "PUT /api/settings/notifications": { status: 400, body: { error: "email: Invalid email address" } },
    });
    renderRoute(<NotificationSettings />, "/settings/notifications");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Send test email" }));
    expect(await screen.findByText("Couldn't send: sender not verified")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("email: Invalid email address")).toBeInTheDocument();
    expect(screen.getByText("No emails yet.")).toBeInTheDocument();
  });
});
