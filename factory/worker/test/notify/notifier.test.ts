import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { getFactorySettings, listNotifications, putNotificationSettings } from "../../src/db/budget";
import { d1Sql, type SqlDb } from "../../src/db/sql";
import { FACTORY_URL, itemUrl, notificationKey, notify, sendTest, type NotifierDeps, type NotifyEvent } from "../../src/notify/notifier";

const db = d1Sql(env.DB);
const BASE = "https://factory.test";

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

afterEach(async () => {
  await db.run("DELETE FROM factory_settings", []);
  await db.run("DELETE FROM notifications", []);
});

type Sent = { to: string; subject: string; text: string };

function deps(over: Partial<NotifierDeps> = {}, sent: Sent[] = []): NotifierDeps & { sent: Sent[]; sleeps: number[] } {
  const sleeps: number[] = [];
  return {
    db,
    send: async (m) => {
      sent.push(m);
    },
    defaultEmail: "owner@example.com",
    baseUrl: BASE,
    now: () => 1_000,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...over,
    sent,
    sleeps,
  };
}

const prOpened = (runId = crypto.randomUUID(), itemId = "item-1"): NotifyEvent => ({
  kind: "pr_opened",
  runId,
  itemId,
  title: "Fix the thing",
  prUrl: "https://github.com/acme/app/pull/7",
});

test("sends once per key; a repeat is a duplicate", async () => {
  const d = deps();
  const e = prOpened();
  expect(await notify(d, e)).toBe("sent");
  expect(await notify(d, e)).toBe("duplicate");
  expect(d.sent).toHaveLength(1);
  expect(d.sent[0].to).toBe("owner@example.com");
  const log = await listNotifications(db, 10);
  expect(log).toHaveLength(1);
  expect(log[0]).toMatchObject({ status: "sent", attempts: 1, kind: "pr_opened" });
});

// C0 and C1 controls, and the Unicode line and paragraph separators.
const CONTROL = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}${String.fromCharCode(0x2028, 0x2029)}]`);

test("a ticket title's line breaks and control characters never reach a subject, and it is cut short", async () => {
  const d = deps();
  const title = `Fix\r\nBcc: evil@example.com\t${String.fromCharCode(0)} the${String.fromCharCode(0x2028)}thing  ${"x".repeat(300)}`;
  await notify(d, { kind: "pr_opened", runId: crypto.randomUUID(), itemId: "item-1", title, prUrl: "https://github.com/acme/app/pull/7" });
  await notify(d, { kind: "needs_you", runId: crypto.randomUUID(), n: 1, itemId: "item-1", title, reason: "Which page?" });
  await notify(d, { kind: "build_failed", runId: crypto.randomUUID(), itemId: "item-1", title, outcome: "No changes made" });
  expect(d.sent).toHaveLength(3);
  for (const { subject } of d.sent) {
    expect(subject).not.toMatch(CONTROL);
    expect(subject).toContain("Fix Bcc: evil@example.com the thing x");
    expect(subject.length).toBeLessThanOrEqual(200);
  }
});

test("a failing send is tried 3 times, then logged failed", async () => {
  const send = vi.fn(async () => {
    throw new Error("smtp down");
  });
  const d = deps({ send });
  expect(await notify(d, prOpened())).toBe("failed");
  expect(send).toHaveBeenCalledTimes(3);
  expect(d.sleeps).toEqual([1000, 4000]);
  const log = await listNotifications(db, 10);
  expect(log[0]).toMatchObject({ status: "failed", attempts: 3, error: "smtp down" });
});

test("a send that fails once then works is logged sent with its attempts", async () => {
  let n = 0;
  const d = deps({
    send: async () => {
      if (++n < 2) throw new Error("blip");
    },
  });
  expect(await notify(d, prOpened())).toBe("sent");
  const log = await listNotifications(db, 10);
  expect(log[0]).toMatchObject({ status: "sent", attempts: 2 });
});

test("a throwing database still returns, never throws", async () => {
  const broken: SqlDb = {
    all: async () => {
      throw new Error("d1 down");
    },
    first: async () => {
      throw new Error("d1 down");
    },
    run: async () => {
      throw new Error("d1 down");
    },
    batch: async () => {
      throw new Error("d1 down");
    },
  };
  const d = deps({ db: broken });
  await expect(notify(d, prOpened())).resolves.toBe("failed");
  expect(d.sent).toHaveLength(0);
});

test("master switch off skips every event", async () => {
  const s = await getFactorySettings(db, "owner@example.com");
  await putNotificationSettings(db, { ...s.notifications, enabled: false });
  const d = deps();
  expect(await notify(d, prOpened())).toBe("skipped");
  expect(d.sent).toHaveLength(0);
  expect(await listNotifications(db, 10)).toHaveLength(0);
});

test("an event switched off is skipped", async () => {
  const s = await getFactorySettings(db, "owner@example.com");
  await putNotificationSettings(db, { ...s.notifications, events: { ...s.notifications.events, pr_opened: false } });
  const d = deps();
  expect(await notify(d, prOpened())).toBe("skipped");
  expect(await notify(d, { kind: "build_failed", runId: crypto.randomUUID(), itemId: "i", title: "t", outcome: "tests_failed" })).toBe("sent");
  expect(d.sent).toHaveLength(1);
});

test("no address means skipped", async () => {
  const d = deps({ defaultEmail: "" });
  expect(await notify(d, prOpened())).toBe("skipped");
  expect(await listNotifications(db, 10)).toHaveLength(0);
});

test("the saved address wins over the default", async () => {
  const s = await getFactorySettings(db, "owner@example.com");
  await putNotificationSettings(db, { ...s.notifications, email: "me@example.com" });
  const d = deps();
  await notify(d, prOpened());
  expect(d.sent[0].to).toBe("me@example.com");
});

test("budget keys include the limit amount", () => {
  expect(notificationKey({ kind: "budget_threshold", limit: "week", periodLabel: "2026-11-30", limitUsd: 5, percent: 80, spentUsd: 4.01 })).toBe(
    "budget:week:2026-11-30:5.00:80",
  );
  expect(
    notificationKey({ kind: "budget_reached", limit: "month", periodLabel: "2026-12-01", limitUsd: 25, spentUsd: 25, resetsAt: 0, timezone: "UTC" }),
  ).toBe("budget:month:2026-12-01:25.00:reached");
});

test("run keys", () => {
  expect(notificationKey({ kind: "needs_you", runId: "r1", n: 2, itemId: "i", title: "t", reason: "r" })).toBe("run:r1:needs_you:2");
  expect(notificationKey({ kind: "pr_opened", runId: "r1", itemId: "i", title: "t", prUrl: "u" })).toBe("run:r1:pr_opened");
  expect(notificationKey({ kind: "build_failed", runId: "r1", itemId: "i", title: "t", outcome: "o" })).toBe("run:r1:failed");
});

test("ticket_sync_failed key and email link to the item", async () => {
  const e: NotifyEvent = { kind: "ticket_sync_failed", itemId: "item-9", title: "Fix the thing", ticketKey: "HHA-9", updateId: "u-1", episode: 5000, error: "ticket not found" };
  expect(notificationKey(e)).toBe("item:item-9:sync_failed:u-1:5000");
  // The same row failing in a later episode (after Retry sync) is a new email.
  expect(notificationKey({ ...e, episode: 9000 })).toBe("item:item-9:sync_failed:u-1:9000");
  expect(FACTORY_URL).toBe("https://factory.philagent.dev");
  expect(itemUrl("item-9")).toBe("https://factory.philagent.dev/items/item-9");
  // On by default.
  expect((await getFactorySettings(db, "owner@example.com")).notifications.events.ticket_sync_failed).toBe(true);

  const d = deps();
  expect(await notify(d, e)).toBe("sent");
  expect(await notify(d, e)).toBe("duplicate");
  expect(d.sent).toEqual([
    {
      to: "owner@example.com",
      subject: "Phil couldn't update the ticket: Fix the thing",
      text: `Phil couldn't update HHA-9 (ticket not found). Later updates carry on; press Retry sync on the item to send this one again.\n\nOpen it: ${BASE}/items/item-9\n`,
    },
  ]);
});

test("emails link to the item or to Settings", async () => {
  const d = deps();
  await notify(d, prOpened(undefined, "item-42"));
  await notify(d, { kind: "needs_you", runId: crypto.randomUUID(), n: 1, itemId: "item-43", title: "Add login", reason: "Which provider?" });
  await notify(d, { kind: "build_failed", runId: crypto.randomUUID(), itemId: "item-44", title: "Add logout", outcome: "tests_failed" });
  await notify(d, { kind: "budget_threshold", limit: "week", periodLabel: "2026-11-30", limitUsd: 5, percent: 80, spentUsd: 4.01 });
  await notify(d, { kind: "budget_reached", limit: "month", periodLabel: "2026-12-01", limitUsd: 25, spentUsd: 25.2, resetsAt: Date.UTC(2027, 0, 1), timezone: "UTC" });
  expect(d.sent).toHaveLength(5);
  expect(d.sent[0].text).toContain(`${BASE}/items/item-42`);
  expect(d.sent[0].text).toContain("https://github.com/acme/app/pull/7");
  expect(d.sent[1].text).toContain(`${BASE}/items/item-43`);
  expect(d.sent[1].text).toContain("Which provider?");
  expect(d.sent[2].text).toContain(`${BASE}/items/item-44`);
  expect(d.sent[3].text).toContain(`${BASE}/settings/budget`);
  expect(d.sent[3].subject).toContain("80%");
  expect(d.sent[4].text).toContain(`${BASE}/settings/budget`);
  expect(d.sent[4].subject).toContain("reached");
});

test("sendTest sends without dedupe and logs a test key", async () => {
  const d = deps();
  expect(await sendTest(d, "x@example.com")).toEqual({ ok: true });
  expect(await sendTest(d, "x@example.com")).toEqual({ ok: true });
  expect(d.sent).toHaveLength(2);
  const log = await listNotifications(db, 10);
  expect(log).toHaveLength(2);
  expect(log.every((l) => l.kind === "test" && l.key.startsWith("test:") && l.status === "sent")).toBe(true);
});

test("sendTest reports a failing send", async () => {
  const d = deps({
    send: async () => {
      throw new Error("rejected");
    },
  });
  expect(await sendTest(d, "x@example.com")).toEqual({ ok: false, error: "rejected" });
  const log = await listNotifications(db, 10);
  expect(log[0]).toMatchObject({ kind: "test", status: "failed" });
});
