import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, test } from "vitest";
import {
  DEFAULT_BUDGET,
  averageBuildCostUsd,
  claimNotification,
  finishNotification,
  getFactorySettings,
  listNotifications,
  putBudgetSettings,
  putNotificationSettings,
  spendBreakdown,
  spendSince,
} from "../../src/db/budget";
import { d1Sql } from "../../src/db/sql";

const db = d1Sql(env.DB);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

// A model call at a chosen time; every test uses its own window of time so they don't see each other's calls.
async function call(over: { at: number; cost: number; step?: string; model?: string; itemId?: string; chatId?: string; runId?: string }) {
  await db.run(
    `INSERT INTO model_calls (id, item_id, chat_id, run_id, step, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1, 0, 0, ?, ?)`,
    [crypto.randomUUID(), over.itemId ?? null, over.chatId ?? null, over.runId ?? null, over.step ?? "build", over.model ?? "m", over.cost, over.at],
  );
}

const notifications = {
  enabled: false,
  email: "you@example.com",
  events: { budget_threshold: false, budget_reached: true, needs_you: false, pr_opened: true, build_failed: false, ticket_sync_failed: false },
};

test("settings default when no row", async () => {
  expect(await getFactorySettings(db, "me@example.com")).toEqual({
    budget: { weekLimitUsd: 5, monthLimitUsd: 25, thresholds: [40, 60, 80, 90], timezone: "UTC" },
    notifications: {
      enabled: true,
      email: "me@example.com",
      events: { budget_threshold: true, budget_reached: true, needs_you: true, pr_opened: true, build_failed: true, ticket_sync_failed: true },
    },
  });
});

test("with no default address set (the secret is missing) the email is empty, which sends nothing", async () => {
  expect((await getFactorySettings(db, undefined)).notifications.email).toBe("");
});

test("putBudgetSettings keeps the notifications half, and the reverse", async () => {
  const budget = { weekLimitUsd: 7.5, monthLimitUsd: 30, thresholds: [50, 95], timezone: "America/Los_Angeles" };
  await putBudgetSettings(db, budget);
  let settings = await getFactorySettings(db, "me@example.com");
  expect(settings.budget).toEqual(budget);
  expect(settings.notifications.email).toBe("me@example.com");

  await putNotificationSettings(db, notifications);
  settings = await getFactorySettings(db, "me@example.com");
  expect(settings).toEqual({ budget, notifications });

  const later = { ...budget, weekLimitUsd: 9 };
  await putBudgetSettings(db, later);
  settings = await getFactorySettings(db, "me@example.com");
  expect(settings).toEqual({ budget: later, notifications });

  const rows = await db.all("SELECT id FROM factory_settings", []);
  expect(rows).toEqual([{ id: 1 }]);
});

test("a saved row missing fields takes the defaults for them", async () => {
  await db.run("UPDATE factory_settings SET json = ? WHERE id = 1", [JSON.stringify({ budget: { weekLimitUsd: 2 }, notifications: { events: { pr_opened: false } } })]);
  const settings = await getFactorySettings(db, "me@example.com");
  expect(settings.budget).toEqual({ ...DEFAULT_BUDGET, weekLimitUsd: 2 });
  expect(settings.notifications).toEqual({
    enabled: true,
    email: "me@example.com",
    events: { budget_threshold: true, budget_reached: true, needs_you: true, pr_opened: false, build_failed: true, ticket_sync_failed: true },
  });
});

test("claimNotification returns null for a key already claimed", async () => {
  const n = { key: "budget:week:2026-12-01:5.00:40", kind: "budget_threshold", subject: "40% used", now: 100 };
  const id = await claimNotification(db, n);
  expect(id).toEqual(expect.any(String));
  expect(await claimNotification(db, { ...n, subject: "again", now: 200 })).toBeNull();

  const [row] = await listNotifications(db, 10);
  expect(row).toEqual({ id, key: n.key, kind: "budget_threshold", subject: "40% used", status: "pending", attempts: 0, error: null, createdAt: 100, sentAt: null });
});

test("finishNotification records the outcome, and listNotifications returns newest first up to the limit", async () => {
  const sent = await claimNotification(db, { key: "k-sent", kind: "pr_opened", subject: "PR", now: 300 });
  const failed = await claimNotification(db, { key: "k-failed", kind: "build_failed", subject: "Failed", now: 400 });
  await finishNotification(db, sent as string, { status: "sent", attempts: 1, error: null, now: 310 });
  await finishNotification(db, failed as string, { status: "failed", attempts: 3, error: "mail down", now: 420 });

  const [newest, middle] = await listNotifications(db, 2);
  expect(newest).toMatchObject({ key: "k-failed", status: "failed", attempts: 3, error: "mail down", sentAt: null });
  expect(middle).toMatchObject({ key: "k-sent", status: "sent", attempts: 1, error: null, sentAt: 310 });
  expect(await listNotifications(db, 2)).toHaveLength(2);
});

test("spendSince sums model_calls at or after the time", async () => {
  await call({ at: 1_000, cost: 0.5 });
  await call({ at: 2_000, cost: 0.25 });
  await call({ at: 3_000, cost: 0.125 });
  expect(await spendSince(db, 2_000)).toBeCloseTo(0.375, 10);
  expect(await spendSince(db, 3_001)).toBe(0);
});

test("spendBreakdown attributes calls through items, chats and runs; a call with none has projectId null", async () => {
  const project = (id: string, name: string) =>
    db.run(
      "INSERT INTO projects (id, name, source_kind, source_ref, repo, status, created_at, updated_at) VALUES (?, ?, 'github', ?, ?, 'active', 1, 1)",
      [id, name, `acme/${id}`, `acme/${id}`],
    );
  await project("proj-a", "Alpha");
  await project("proj-b", "Beta");
  await project("proj-c", "Gamma");
  await db.run(
    `INSERT INTO items (id, project_id, source_kind, external_id, external_key, external_url, title, state, thread_id, created_at, updated_at)
     VALUES ('item-a', 'proj-a', 'github', '1', '#1', 'u', 't', 'ready', 'item:item-a', 1, 1)`,
    [],
  );
  await db.run("INSERT INTO chats (id, project_id, title, state, created_at) VALUES ('chat-b', 'proj-b', 'c', 'open', 1)", []);
  await db.run("INSERT INTO runs (id, item_id, project_id, attempt, status, stage, budget_usd) VALUES ('run-c', 'item-gone', 'proj-c', 1, 'running', 'build', 1)", []);

  const at = 10_000;
  await call({ at, cost: 1, step: "triage", model: "small", itemId: "item-a" });
  await call({ at, cost: 2, step: "build", model: "big", itemId: "item-a", runId: "run-c" });
  await call({ at, cost: 4, step: "converse", model: "small", chatId: "chat-b" });
  await call({ at, cost: 8, step: "build", model: "big", runId: "run-c" });
  await call({ at, cost: 16, step: "classify_mention", model: "small" });
  await call({ at: at - 1, cost: 32, step: "build", model: "big", itemId: "item-a" });

  expect(await spendBreakdown(db, at)).toEqual({
    byProject: [
      { projectId: null, name: null, costUsd: 16, bySteps: { classify_mention: 16 } },
      { projectId: "proj-c", name: "Gamma", costUsd: 8, bySteps: { build: 8 } },
      { projectId: "proj-b", name: "Beta", costUsd: 4, bySteps: { converse: 4 } },
      { projectId: "proj-a", name: "Alpha", costUsd: 3, bySteps: { triage: 1, build: 2 } },
    ],
    byStepModel: [
      { step: "classify_mention", model: "small", costUsd: 16 },
      { step: "build", model: "big", costUsd: 10 },
      { step: "converse", model: "small", costUsd: 4 },
      { step: "triage", model: "small", costUsd: 1 },
    ],
  });
});

test("averageBuildCostUsd is 1 with fewer than 3 ended runs, else the mean of the last 10", async () => {
  await db.run("DELETE FROM runs", []);
  const run = (id: string, spent: number, endedAt: number | null) =>
    db.run(
      "INSERT INTO runs (id, item_id, project_id, attempt, status, stage, budget_usd, spent_usd, ended_at) VALUES (?, 'i', 'p', 1, 'pr_open', 'pr', 10, ?, ?)",
      [id, spent, endedAt],
    );
  expect(await averageBuildCostUsd(db)).toBe(1);

  await run("r1", 2, 1);
  await run("r2", 4, 2);
  await run("still-running", 100, null);
  expect(await averageBuildCostUsd(db)).toBe(1);

  await run("r3", 6, 3);
  expect(await averageBuildCostUsd(db)).toBe(4);

  // Runs that cost nothing (dropped before they started, replaced by a retry) don't count.
  await run("dropped-1", 0, 4);
  await run("dropped-2", 0, 5);
  expect(await averageBuildCostUsd(db)).toBe(4);

  // Ten more recent runs push the first three out of the window.
  for (let i = 0; i < 10; i++) await run(`recent-${i}`, 10, 100 + i);
  expect(await averageBuildCostUsd(db)).toBe(10);

  // Runs that ended at the same moment: the ones written last are the most recent.
  await run("tied-old", 99, 500);
  for (let i = 0; i < 10; i++) await run(`tied-${i}`, 20, 500);
  expect(await averageBuildCostUsd(db)).toBe(20);
});
