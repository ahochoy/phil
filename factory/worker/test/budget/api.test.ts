import { SELF, applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { clearAccessKeyCache } from "../../src/access";
import { handleBudgetApi } from "../../src/budget/api";
import { DEFAULT_BUDGET, getFactorySettings, listNotifications, putBudgetSettings, putNotificationSettings, type NotificationSettings } from "../../src/db/budget";
import { createChat, createProject, recordModelCall, upsertItem } from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";
import type { NotifierDeps } from "../../src/notify/notifier";
import { CERTS_URL, type AccessKey, accessJwt, accessKey, jwksRoute, mockFetch } from "../support/access";

const db = d1Sql(env.DB);
let key: AccessKey;

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
  key = await accessKey();
});

beforeEach(async () => {
  clearAccessKeyCache();
  mockFetch({ [CERTS_URL]: jwksRoute(key) });
  await db.run("DELETE FROM factory_settings", []);
  await db.run("DELETE FROM notifications", []);
  await db.run("DELETE FROM model_calls", []);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ORIGIN = "https://factory.test";

async function api(path: string, init: { method?: string; json?: unknown } = {}): Promise<Response> {
  const headers = new Headers({ "Cf-Access-Jwt-Assertion": await accessJwt(key), Origin: ORIGIN });
  if (init.json !== undefined) headers.set("Content-Type", "application/json");
  return SELF.fetch(`https://factory.test${path}`, {
    method: init.method,
    headers,
    body: init.json !== undefined ? JSON.stringify(init.json) : undefined,
  });
}

const put = (path: string, json: unknown) => api(path, { method: "PUT", json });

const NOTIFICATIONS: NotificationSettings = {
  enabled: true,
  email: "me@example.com",
  events: { budget_threshold: true, budget_reached: true, needs_you: true, pr_opened: true, build_failed: false, ticket_sync_failed: false },
};

describe("settings/budget", () => {
  test("GET returns the saved budget, or the defaults", async () => {
    const res = await api("/api/settings/budget");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ budget: DEFAULT_BUDGET });
  });

  test("PUT rejects 0, 10,001, non-finite limits, unsorted or duplicate thresholds, 0 or 100, and Mars/Base", async () => {
    const bad: Record<string, unknown>[] = [
      { weekLimitUsd: 0 },
      { weekLimitUsd: -1 },
      { monthLimitUsd: 0 },
      { weekLimitUsd: 10_001 },
      { monthLimitUsd: 10_001 },
      { weekLimitUsd: null },
      { weekLimitUsd: "5" },
      { thresholds: [60, 40] },
      { thresholds: [40, 40] },
      { thresholds: [0, 50] },
      { thresholds: [50, 100] },
      { thresholds: [50.5] },
      { thresholds: ["50"] },
      { timezone: "Mars/Base" },
      { timezone: "" },
    ];
    for (const change of bad) {
      const res = await put("/api/settings/budget", { ...DEFAULT_BUDGET, ...change });
      expect(res.status, JSON.stringify(change)).toBe(400);
      expect(await res.json()).toEqual({ error: expect.any(String) });
    }
    // The edges are fine: 10,000 and the thresholds 1 and 99.
    const edge = { ...DEFAULT_BUDGET, weekLimitUsd: 10_000, monthLimitUsd: 10_000, thresholds: [1, 99] };
    expect((await put("/api/settings/budget", edge)).status).toBe(200);
    // Non-finite numbers can't travel as JSON; a body naming them is a 400 too.
    const res = await SELF.fetch("https://factory.test/api/settings/budget", {
      method: "PUT",
      headers: { "Cf-Access-Jwt-Assertion": await accessJwt(key), Origin: ORIGIN, "Content-Type": "application/json" },
      body: '{"weekLimitUsd":1e999,"monthLimitUsd":25,"thresholds":[40],"timezone":"UTC"}',
    });
    expect(res.status).toBe(400);
    // Missing or extra fields too.
    expect((await put("/api/settings/budget", { weekLimitUsd: 5 })).status).toBe(400);
    expect((await put("/api/settings/budget", { ...DEFAULT_BUDGET, extra: 1 })).status).toBe(400);
    // Nothing bad was saved.
    expect((await getFactorySettings(db, "x@example.com")).budget).toEqual(edge);
  });

  test("PUT saves, returns it, and tells the Ledger", async () => {
    const budget = { weekLimitUsd: 7.5, monthLimitUsd: 30, thresholds: [50, 75], timezone: "America/Los_Angeles" };
    const res = await put("/api/settings/budget", budget);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ budget });
    expect((await getFactorySettings(db, "x@example.com")).budget).toEqual(budget);
    expect(await (await api("/api/settings/budget")).json()).toEqual({ budget });
    // The Ledger read the new limits straight away (settingsChanged), not at its next alarm.
    const status = await env.LEDGER.getByName("factory").status();
    expect(status).toMatchObject({ week: { limitUsd: 7.5 }, month: { limitUsd: 30 } });
  });

  test("a method other than GET or PUT is refused", async () => {
    expect((await api("/api/settings/budget", { method: "DELETE" })).status).toBe(405);
  });
});

describe("settings/notifications", () => {
  test("GET returns the saved settings, or the defaults with the default address", async () => {
    const res = await api("/api/settings/notifications");
    expect(res.status).toBe(200);
    const { notifications } = (await res.json()) as { notifications: NotificationSettings };
    expect(notifications).toMatchObject({ enabled: true, email: env.NOTIFY_DEFAULT_EMAIL });
    expect(Object.values(notifications.events)).toEqual([true, true, true, true, true, true]);
  });

  test("PUT rejects a bad email and saves a good one", async () => {
    for (const email of ["", "nope", "a@b", "a b@example.com", `${"a".repeat(250)}@example.com`, 5]) {
      const res = await put("/api/settings/notifications", { ...NOTIFICATIONS, email });
      expect(res.status, String(email)).toBe(400);
      expect(await res.json()).toEqual({ error: expect.any(String) });
    }
    expect((await put("/api/settings/notifications", { ...NOTIFICATIONS, enabled: "yes" })).status).toBe(400);
    expect((await put("/api/settings/notifications", { ...NOTIFICATIONS, events: { ...NOTIFICATIONS.events, other: true } })).status).toBe(400);
    expect((await put("/api/settings/notifications", { enabled: true, email: "me@example.com" })).status).toBe(400);

    const res = await put("/api/settings/notifications", NOTIFICATIONS);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ notifications: NOTIFICATIONS });
    expect((await getFactorySettings(db, "x@example.com")).notifications).toEqual(NOTIFICATIONS);

    // A settings page that doesn't know ticket_sync_failed yet leaves it on.
    const { ticket_sync_failed: _, ...older } = NOTIFICATIONS.events;
    const saved = await put("/api/settings/notifications", { ...NOTIFICATIONS, events: older });
    expect(saved.status).toBe(200);
    expect((await getFactorySettings(db, "x@example.com")).notifications.events).toEqual({ ...older, ticket_sync_failed: true });
  });

  test("saving one half leaves the other", async () => {
    await put("/api/settings/notifications", NOTIFICATIONS);
    await put("/api/settings/budget", { ...DEFAULT_BUDGET, weekLimitUsd: 9 });
    const settings = await getFactorySettings(db, "x@example.com");
    expect(settings.notifications).toEqual(NOTIFICATIONS);
    expect(settings.budget.weekLimitUsd).toBe(9);
  });
});

describe("settings/notifications/test", () => {
  function notifier(send: NotifierDeps["send"]): (e: unknown) => NotifierDeps {
    return () => ({ db, send, defaultEmail: "owner@example.com", baseUrl: ORIGIN, now: () => 1_000, sleep: async () => {} });
  }
  const call = (deps: { notifier: (e: unknown) => NotifierDeps }) =>
    handleBudgetApi(new Request("https://factory.test/api/settings/notifications/test", { method: "POST" }), env, ["settings", "notifications", "test"], deps as never);

  test("sends to the saved address and reports failure without throwing", async () => {
    await putNotificationSettings(db, NOTIFICATIONS);
    const sent: { to: string }[] = [];
    const ok = await call({ notifier: notifier(async (m) => void sent.push(m)) });
    expect(ok?.status).toBe(200);
    expect(await ok?.json()).toEqual({ ok: true });
    expect(sent.map((m) => m.to)).toEqual(["me@example.com"]);

    const failed = await call({
      notifier: notifier(async () => {
        throw new Error("mail is down");
      }),
    });
    expect(failed?.status).toBe(200);
    expect(await failed?.json()).toEqual({ ok: false, error: "mail is down" });
  });

  test("with no address saved, the default address gets it", async () => {
    const sent: { to: string }[] = [];
    await call({ notifier: notifier(async (m) => void sent.push(m)) });
    expect(sent.map((m) => m.to)).toEqual([env.NOTIFY_DEFAULT_EMAIL]);
  });

  test("POST only", async () => {
    expect((await api("/api/settings/notifications/test")).status).toBe(405);
  });
});

describe("GET /api/notifications", () => {
  async function seed(n: number) {
    for (let i = 1; i <= n; i++) {
      await db.run("INSERT INTO notifications (id, key, kind, subject, status, attempts, created_at) VALUES (?, ?, 'pr_opened', ?, 'sent', 1, ?)", [`id-${i}`, `k${i}`, `Subject ${i}`, i * 1000]);
    }
  }

  test("returns the newest first, capped by limit", async () => {
    await seed(30);
    const def = (await (await api("/api/notifications")).json()) as { notifications: { subject: string }[] };
    expect(def.notifications).toHaveLength(20);
    expect(def.notifications[0].subject).toBe("Subject 30");
    expect(def.notifications[19].subject).toBe("Subject 11");

    const three = (await (await api("/api/notifications?limit=3")).json()) as { notifications: { subject: string; key: string }[] };
    expect(three.notifications.map((n) => n.subject)).toEqual(["Subject 30", "Subject 29", "Subject 28"]);
    expect(three.notifications[0]).toMatchObject({ key: "k30", kind: "pr_opened", status: "sent", attempts: 1, error: null, createdAt: 30_000 });
    expect(((await (await api("/api/notifications?limit=100")).json()) as { notifications: unknown[] }).notifications).toHaveLength(30);
    expect(await listNotifications(db, 1)).toHaveLength(1);
  });

  test("a limit outside 1 to 100 is a 400", async () => {
    for (const limit of ["0", "101", "-1", "abc", "1.5", ""]) {
      const res = await api(`/api/notifications?limit=${limit}`);
      expect(res.status, limit).toBe(400);
      expect(await res.json()).toEqual({ error: expect.any(String) });
    }
  });
});

describe("GET /api/spend", () => {
  test("totals seeded model_calls per project and per step and model", async () => {
    const shop = await createProject(db, { name: "Shop", sourceKind: "github", sourceRef: "acme/shop", repo: "acme/shop", status: "active", specMd: "", contextMd: "", policyMd: "", settings: {} });
    const blog = await createProject(db, { name: "Blog", sourceKind: "github", sourceRef: "acme/blog", repo: "acme/blog", status: "active", specMd: "", contextMd: "", policyMd: "", settings: {} });
    const { item } = await upsertItem(db, shop.id, { kind: "github", externalId: "1", externalKey: "#1", externalUrl: "https://github.com/acme/shop/issues/1", title: "One" });
    const chat = await createChat(db, blog.id);
    const call = (over: Record<string, unknown>) =>
      recordModelCall(db, { step: "triage", model: "m1", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.1, ...over } as Parameters<typeof recordModelCall>[1]);
    await call({ itemId: item.id, costUsd: 0.25 });
    await call({ itemId: item.id, step: "plan", model: "m2", costUsd: 0.5 });
    await call({ chatId: chat.id, step: "converse", costUsd: 0.125 });
    await call({ step: "classify_mention", costUsd: 0.0625 });

    const res = await api("/api/spend");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: { week: { limitUsd: number }; month: { limitUsd: number } };
      week: { byProject: unknown[]; byStepModel: unknown[] };
      month: { byProject: unknown[]; byStepModel: unknown[] };
    };
    expect(body.status.week).toHaveProperty("limitUsd");
    expect(body.status.month).toHaveProperty("limitUsd");
    const expected = {
      byProject: [
        { projectId: shop.id, name: "Shop", costUsd: 0.75, bySteps: { triage: 0.25, plan: 0.5 } },
        { projectId: blog.id, name: "Blog", costUsd: 0.125, bySteps: { converse: 0.125 } },
        { projectId: null, name: null, costUsd: 0.0625, bySteps: { classify_mention: 0.0625 } },
      ],
      byStepModel: [
        { step: "plan", model: "m2", costUsd: 0.5 },
        { step: "triage", model: "m1", costUsd: 0.25 },
        { step: "converse", model: "m1", costUsd: 0.125 },
        { step: "classify_mention", model: "m1", costUsd: 0.0625 },
      ],
    };
    expect(body.week).toEqual(expected);
    expect(body.month).toEqual(expected);
  });

  test("status carries the Ledger's view", async () => {
    await putBudgetSettings(db, { ...DEFAULT_BUDGET, weekLimitUsd: 6 });
    await env.LEDGER.getByName("factory").settingsChanged();
    const body = (await (await api("/api/spend")).json()) as { status: { week: { limitUsd: number }; timezone: string } };
    expect(body.status.week.limitUsd).toBe(6);
    expect(body.status.timezone).toBe("UTC");
  });

  test("GET only", async () => {
    expect((await api("/api/spend", { method: "POST" })).status).toBe(405);
  });
});

test("an unknown settings path is a 404", async () => {
  expect((await api("/api/settings/other")).status).toBe(404);
  expect((await api("/api/settings")).status).toBe(404);
});
