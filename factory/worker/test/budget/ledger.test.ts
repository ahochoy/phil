import { applyD1Migrations, runInDurableObject, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import type { Ledger } from "../../src/budget/ledger";
import { DEFAULT_BUDGET, putBudgetSettings, type BudgetSettings } from "../../src/db/budget";
import { recordModelCall } from "../../src/db/repo";
import { type SqlDb, d1Sql } from "../../src/db/sql";
import type { NotifyEvent } from "../../src/notify/notifier";

const db = d1Sql(env.DB);

// Every clock here is far in the future: the Ledger arms real alarms at hook-clock times, and a past
// time would fire them for real mid-test. It also keeps other tests' model_calls (stamped now) out of
// every period. 2093-06-01 is a Monday, like 2026-06-01 (Review Focus 5).
const FAR = Date.UTC(2090, 0, 1);
const MIN = 60_000;
const at = (iso: string) => Date.parse(iso);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

afterEach(async () => {
  await db.run("DELETE FROM factory_settings", []);
  await db.run("DELETE FROM model_calls WHERE at >= ?", [FAR]);
});

// A model call recorded the way the app records them, then moved to `atMs`.
async function seedCall(atMs: number, usd: number): Promise<void> {
  const tag = crypto.randomUUID();
  await recordModelCall(db, {
    step: "triage",
    model: "test/model",
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: usd,
    gatewayLogId: tag,
  });
  await db.run("UPDATE model_calls SET at = ? WHERE gateway_log_id = ?", [atMs, tag]);
}

async function setBudget(b: Partial<BudgetSettings>): Promise<void> {
  await putBudgetSettings(db, { ...DEFAULT_BUDGET, ...b });
}

async function ledger(t0: number) {
  const clock = { t: t0 };
  const sent: NotifyEvent[] = [];
  const released: string[] = [];
  const failing = new Set<string>();
  const stub = env.LEDGER.getByName(crypto.randomUUID());
  await runInDurableObject(stub, (l: Ledger) => {
    l.hooks = {
      now: () => clock.t,
      notify: async (e) => {
        sent.push(e);
      },
      release: async (projectId) => {
        if (failing.has(projectId)) throw new Error(`project ${projectId} unreachable`);
        released.push(projectId);
      },
    };
  });
  const alarm = () => runInDurableObject(stub, (l: Ledger) => l.alarm());
  const kv = <T>(key: string) => runInDurableObject(stub, (_l: Ledger, state) => state.storage.kv.get<T>(key));
  const alarmAt = () => runInDurableObject(stub, (_l: Ledger, state) => state.storage.getAlarm());
  const reached = () => sent.filter((e) => e.kind === "budget_reached");
  const thresholds = () => sent.filter((e) => e.kind === "budget_threshold");
  return { stub, clock, sent, released, failing, alarm, kv, alarmAt, reached, thresholds };
}

// A UTC week inside one month: Monday 2093-06-15 to Monday 2093-06-22.
const WEEK_START = at("2093-06-15T00:00:00Z");
const WEEK_END = at("2093-06-22T00:00:00Z");
const WED = at("2093-06-17T12:00:00Z");

test("reserve is refused once spend plus holds reaches the week limit, with the reset time", async () => {
  await seedCall(WEEK_START + 3600_000, 4);
  const l = await ledger(WED);
  expect(await l.stub.reserve(0.5, { projectId: "p1" })).toMatchObject({ ok: true });
  expect(await l.stub.reserve(0.5, { projectId: "p1" })).toMatchObject({ ok: true });
  // 4 spent + 1 held = the $5 limit.
  const refused = await l.stub.reserve(0.1, { projectId: "p1", itemId: "i1" });
  expect(refused).toEqual({ ok: false, limit: "week", spentUsd: 4, limitUsd: 5, resetsAt: WEEK_END, timezone: "UTC" });
  expect(await l.kv<string[]>("waiting")).toEqual(["p1"]);
  const status = await l.stub.status();
  expect(status.reached).toEqual({ limit: "week", spentUsd: 4, limitUsd: 5, resetsAt: WEEK_END, timezone: "UTC" });
  expect(status.week).toMatchObject({ spentUsd: 4, limitUsd: 5, holdsUsd: 1, start: WEEK_START, resetsAt: WEEK_END, reached: true });
  expect(status.month).toMatchObject({ spentUsd: 4, limitUsd: 25, reached: false });
});

test("a reserve whose own estimate passes the limit is allowed while spend plus holds is under it", async () => {
  await seedCall(WEEK_START + 3600_000, 4.9);
  const l = await ledger(WED);
  expect(await l.stub.reserve(2, {})).toMatchObject({ ok: true });
  expect(await l.stub.reserve(0.01, {})).toMatchObject({ ok: false, limit: "week" });
});

test("the month limit refuses even when the week has room", async () => {
  // Spent in the month's previous week; the current week (from 2093-06-22) has nothing yet.
  await seedCall(at("2093-06-16T10:00:00Z"), 24.5);
  const l = await ledger(at("2093-06-24T12:00:00Z"));
  expect(await l.stub.reserve(0.6, {})).toMatchObject({ ok: true });
  const refused = await l.stub.reserve(0.1, { projectId: "p1" });
  expect(refused).toEqual({ ok: false, limit: "month", spentUsd: 24.5, limitUsd: 25, resetsAt: at("2093-07-01T00:00:00Z"), timezone: "UTC" });
  expect((await l.stub.status()).week).toMatchObject({ spentUsd: 0, holdsUsd: 0.6, reached: false });

  // Both reached: the week is reported first.
  await setBudget({ weekLimitUsd: 0.5 });
  await l.stub.settingsChanged();
  expect(await l.stub.reserve(0.1, {})).toMatchObject({ ok: false, limit: "week", limitUsd: 0.5 });
  expect((await l.stub.status()).reached).toMatchObject({ limit: "week" });
});

test("holds count against the limit and expire after 10 minutes", async () => {
  const l = await ledger(WED);
  expect(await l.stub.reserve(3, {})).toMatchObject({ ok: true });
  expect(await l.stub.reserve(2.5, {})).toMatchObject({ ok: true });
  expect(await l.stub.reserve(0.1, {})).toMatchObject({ ok: false, limit: "week", spentUsd: 0 });
  l.clock.t += 10 * MIN - 1;
  expect(await l.stub.reserve(0.1, {})).toMatchObject({ ok: false });
  l.clock.t += 1;
  expect(await l.stub.reserve(0.1, {})).toMatchObject({ ok: true });
  expect((await l.stub.status()).week).toMatchObject({ spentUsd: 0, holdsUsd: 0.1, reached: false });
});

test("settle adds the real cost and drops the hold; release drops it without cost", async () => {
  const l = await ledger(WED);
  const r1 = await l.stub.reserve(1, {});
  const r2 = await l.stub.reserve(2, {});
  if (!r1.ok || !r2.ok) throw new Error("reserve refused");
  expect((await l.stub.status()).week).toMatchObject({ spentUsd: 0, holdsUsd: 3 });

  await l.stub.settle(r1.id, 0.4);
  let s = await l.stub.status();
  expect(s.week).toMatchObject({ spentUsd: 0.4, holdsUsd: 2 });
  expect(s.month).toMatchObject({ spentUsd: 0.4, holdsUsd: 2 });

  await l.stub.release(r2.id);
  s = await l.stub.status();
  expect(s.week).toMatchObject({ spentUsd: 0.4, holdsUsd: 0 });

  // A settle for a hold already gone (expired, or never known) still counts its cost.
  await l.stub.settle("unknown-hold", 0.1);
  s = await l.stub.status();
  expect(s.week.spentUsd).toBeCloseTo(0.5);
  expect(s.month.spentUsd).toBeCloseTo(0.5);
});

test("exempt reserves are never refused but still count", async () => {
  await seedCall(WEEK_START + 3600_000, 5);
  const l = await ledger(WED);
  expect(await l.stub.reserve(0.01, { projectId: "p1" })).toMatchObject({ ok: false, limit: "week" });
  const r = await l.stub.reserve(0.01, { projectId: "p2" }, { exempt: true });
  if (!r.ok) throw new Error("exempt reserve refused");
  expect((await l.stub.status()).week.holdsUsd).toBeCloseTo(0.01);
  // Only the refused project waits.
  expect(await l.kv<string[]>("waiting")).toEqual(["p1"]);
  await l.stub.settle(r.id, 0.02);
  const s = await l.stub.status();
  expect(s.week.spentUsd).toBeCloseTo(5.02);
  expect(s.month.spentUsd).toBeCloseTo(5.02);
  expect(s.week.holdsUsd).toBe(0);
});

test("recompute from model_calls catches a settle that never arrived", async () => {
  const l = await ledger(WED);
  const r = await l.stub.reserve(0.5, {});
  expect(r.ok).toBe(true);
  // The call went out and was recorded, but its settle was lost.
  await seedCall(WED + MIN, 1);
  expect((await l.stub.status()).week).toMatchObject({ spentUsd: 0, holdsUsd: 0.5 });

  l.clock.t = WED + 15 * MIN;
  await l.alarm();
  const s = await l.stub.status();
  expect(s.week).toMatchObject({ spentUsd: 1, holdsUsd: 0 });
  expect(s.month).toMatchObject({ spentUsd: 1, holdsUsd: 0 });
  expect(await l.kv<Record<string, unknown>>("holds")).toEqual({});
  expect(await l.kv<number>("recomputedAt")).toBe(WED + 15 * MIN);
  // The next alarm is at most 15 minutes away.
  expect(await l.alarmAt()).toBe(WED + 30 * MIN);
});

test("each threshold alert is sent once per limit amount; raising the limit re-arms it", async () => {
  const l = await ledger(WED);
  const spend = async (usd: number) => {
    const r = await l.stub.reserve(usd, {});
    if (!r.ok) throw new Error("reserve refused");
    await l.stub.settle(r.id, usd);
  };
  await spend(2.1); // 42% of $5
  expect(l.thresholds()).toEqual([
    { kind: "budget_threshold", limit: "week", periodLabel: "2093-06-15", limitUsd: 5, percent: 40, spentUsd: 2.1 },
  ]);
  await spend(0.1);
  expect(l.thresholds()).toHaveLength(1);
  await spend(1); // 64%
  expect(l.thresholds().map((e) => [e.limitUsd, e.percent])).toEqual([[5, 40], [5, 60]]);

  await l.stub.settingsChanged();
  expect(l.thresholds()).toHaveLength(2);

  // A new amount starts its alerts over: $3.20 of $6 is 53%.
  await setBudget({ weekLimitUsd: 6 });
  await l.stub.settingsChanged();
  expect(l.thresholds().map((e) => [e.limitUsd, e.percent])).toEqual([[5, 40], [5, 60], [6, 40]]);
  await l.stub.settingsChanged();
  await l.alarm();
  expect(l.thresholds()).toHaveLength(3);
  expect(l.sent.every((e) => e.kind !== "budget_reached")).toBe(true);
});

test("budget_reached is sent once when the limit is reached", async () => {
  await seedCall(WEEK_START + 3600_000, 4);
  const l = await ledger(WED);
  const r = await l.stub.reserve(1.5, {});
  if (!r.ok) throw new Error("reserve refused");
  await l.stub.settle(r.id, 1.2);
  expect(l.reached()).toEqual([
    { kind: "budget_reached", limit: "week", periodLabel: "2093-06-15", limitUsd: 5, spentUsd: 5.2, resetsAt: WEEK_END, timezone: "UTC" },
  ]);
  const r2 = await l.stub.reserve(0.01, {}, { exempt: true });
  if (!r2.ok) throw new Error("exempt reserve refused");
  await l.stub.settle(r2.id, 0.01);
  await l.stub.settingsChanged();
  l.clock.t += 15 * MIN;
  await l.alarm();
  expect(l.reached()).toHaveLength(1);
});

test("the week resets at Monday 00:00 local: alerts clear, spend restarts, waiting projects are released", async () => {
  await setBudget({ timezone: "Asia/Tokyo" });
  // Monday 2093-06-15 00:00 in Tokyo is 2093-06-14T15:00Z; the week ends 2093-06-21T15:00Z.
  const tokyoWeekStart = at("2093-06-14T15:00:00Z");
  const tokyoWeekEnd = at("2093-06-21T15:00:00Z");
  await seedCall(tokyoWeekStart + 3600_000, 5);
  const l = await ledger(tokyoWeekEnd - 60 * MIN); // Sunday 23:00 in Tokyo
  expect(await l.stub.reserve(0.1, { projectId: "p1" })).toEqual({
    ok: false,
    limit: "week",
    spentUsd: 5,
    limitUsd: 5,
    resetsAt: tokyoWeekEnd,
    timezone: "Asia/Tokyo",
  });
  const r = await l.stub.reserve(0.01, {}, { exempt: true });
  if (!r.ok) throw new Error("exempt reserve refused");
  await l.stub.settle(r.id, 0.01);
  expect(l.reached()).toHaveLength(1);
  expect((await l.kv<string[]>("alerted"))?.some((k) => k.startsWith("budget:week:"))).toBe(true);
  expect(await l.alarmAt()).toBe(tokyoWeekEnd - 45 * MIN);

  l.clock.t = tokyoWeekEnd;
  await l.alarm();
  const s = await l.stub.status();
  expect(s.week).toMatchObject({ spentUsd: 0, start: tokyoWeekEnd, resetsAt: at("2093-06-28T15:00:00Z"), reached: false });
  // Mid-month: the month keeps its spend (recomputed from model_calls, which holds the seeded $5).
  expect(s.month).toMatchObject({ spentUsd: 5, start: at("2093-05-31T15:00:00Z") });
  expect(s.reached).toBeNull();
  expect((await l.kv<string[]>("alerted"))?.some((k) => k.startsWith("budget:week:"))).toBe(false);
  expect(l.released).toEqual(["p1"]);
  expect(await l.kv<string[]>("waiting")).toEqual([]);
});

test("a timezone change applies from the next boundary, not the current period", async () => {
  const l = await ledger(WED);
  expect((await l.stub.status()).week).toMatchObject({ start: WEEK_START, resetsAt: WEEK_END });

  await setBudget({ timezone: "America/New_York" });
  await l.stub.settingsChanged();
  let s = await l.stub.status();
  expect(s.timezone).toBe("America/New_York");
  expect(s.week).toMatchObject({ start: WEEK_START, resetsAt: WEEK_END });
  // A refusal says when its period really resets, in the timezone that period runs in.
  await setBudget({ timezone: "America/New_York", weekLimitUsd: 0.5 });
  await l.stub.settingsChanged();
  expect(await l.stub.reserve(0.6, {})).toMatchObject({ ok: true });
  expect(await l.stub.reserve(0.1, {})).toMatchObject({ ok: false, resetsAt: WEEK_END, timezone: "UTC" });

  // At the UTC reset it is still Sunday evening in New York: that partial week joins the next New York
  // week, so no stretch of time is counted twice or gets a fresh limit of its own.
  l.clock.t = WEEK_END;
  await l.alarm();
  s = await l.stub.status();
  const nyMonday = at("2093-06-29T04:00:00Z"); // Monday 2093-06-29 00:00 EDT
  expect(s.week).toMatchObject({ start: WEEK_END, resetsAt: nyMonday });
  // The month's boundary hasn't come: it still runs on UTC.
  expect(s.month).toMatchObject({ start: at("2093-06-01T00:00:00Z"), resetsAt: at("2093-07-01T00:00:00Z") });

  l.clock.t = nyMonday;
  await l.alarm();
  expect((await l.stub.status()).week).toMatchObject({ start: nyMonday, resetsAt: at("2093-07-06T04:00:00Z") });
});

test("a month boundary that is also a Monday resets both once", async () => {
  await setBudget({ timezone: "America/Los_Angeles" });
  // Monday 2093-06-01 00:00 PDT.
  const boundary = at("2093-06-01T07:00:00Z");
  await seedCall(boundary - 3 * 3600_000, 25);
  const l = await ledger(boundary - 2 * 3600_000); // Sunday 22:00 in Los Angeles
  let s = await l.stub.status();
  expect(s.week).toMatchObject({ resetsAt: boundary, reached: true });
  expect(s.month).toMatchObject({ resetsAt: boundary, reached: true });
  expect(await l.stub.reserve(0.1, { projectId: "p1" })).toMatchObject({ ok: false, limit: "week" });
  const r = await l.stub.reserve(0.01, {}, { exempt: true });
  if (!r.ok) throw new Error("exempt reserve refused");
  await l.stub.settle(r.id, 0.01);
  expect(l.reached().map((e) => e.limit)).toEqual(["week", "month"]);
  expect(await l.alarmAt()).toBe(boundary - 105 * MIN);

  l.clock.t = boundary;
  await l.alarm();
  s = await l.stub.status();
  expect(s.week).toMatchObject({ spentUsd: 0, start: boundary, resetsAt: at("2093-06-08T07:00:00Z"), reached: false });
  expect(s.month).toMatchObject({ spentUsd: 0, start: boundary, resetsAt: at("2093-07-01T07:00:00Z"), reached: false });
  expect(await l.kv<string[]>("alerted")).toEqual([]);
  expect(l.released).toEqual(["p1"]);

  // A second alarm in the same instant changes nothing and releases nobody again.
  await l.alarm();
  s = await l.stub.status();
  expect(s.week.start).toBe(boundary);
  expect(s.month.start).toBe(boundary);
  expect(l.released).toEqual(["p1"]);
});

test("settingsChanged with a limit below spend is reached and releases nothing; raising past spend releases", async () => {
  await seedCall(WEEK_START + 3600_000, 3);
  const l = await ledger(WED);
  await setBudget({ weekLimitUsd: 2 });
  await l.stub.settingsChanged();
  expect((await l.stub.status()).reached).toMatchObject({ limit: "week", spentUsd: 3, limitUsd: 2 });
  expect(await l.stub.reserve(0.1, { projectId: "p1" })).toMatchObject({ ok: false, limit: "week" });
  await l.stub.settingsChanged();
  expect(l.released).toEqual([]);

  // Equal to spend is still reached: no release is armed.
  const armed = await l.alarmAt();
  await setBudget({ weekLimitUsd: 3 });
  await l.stub.settingsChanged();
  expect(await l.alarmAt()).toBe(armed);
  await l.alarm();
  expect(l.released).toEqual([]);
  expect(await l.kv<string[]>("waiting")).toEqual(["p1"]);

  await setBudget({ weekLimitUsd: 4 });
  await l.stub.settingsChanged();
  expect((await l.stub.status()).reached).toBeNull();
  // The release runs on the alarm, armed for now.
  expect(await l.alarmAt()).toBe(l.clock.t);
  await l.alarm();
  expect(l.released).toEqual(["p1"]);
  expect(await l.kv<string[]>("waiting")).toEqual([]);
});

test("settingsChanged returns without waiting for a slow release; the alarm it arms for now releases", async () => {
  await seedCall(WEEK_START + 3600_000, 5);
  const l = await ledger(WED);
  expect(await l.stub.reserve(0.1, { projectId: "p1" })).toMatchObject({ ok: false });
  // p1's project is busy for minutes (its serial chain): its release doesn't answer until told to.
  let answer: () => void = () => undefined;
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  const calls: string[] = [];
  await runInDurableObject(l.stub, (ledger: Ledger) => {
    ledger.hooks.release = async (projectId) => {
      calls.push(projectId);
      await answered;
    };
  });

  await setBudget({ weekLimitUsd: 10 });
  await l.stub.settingsChanged();
  // The new limit applies at once; the release is left to the alarm.
  expect((await l.stub.status()).reached).toBeNull();
  expect(calls).toEqual([]);
  expect(await l.alarmAt()).toBe(l.clock.t);

  const alarm = l.alarm();
  await vi.waitFor(() => expect(calls).toEqual(["p1"]));
  answer();
  await alarm;
  expect(await l.kv<string[]>("waiting")).toEqual([]);
});

test("a project whose release throws stays waiting and is retried on the next alarm, others are released", async () => {
  await seedCall(WEEK_START + 3600_000, 5);
  const l = await ledger(WED);
  for (const p of ["p1", "p2", "p3"]) expect(await l.stub.reserve(0.1, { projectId: p })).toMatchObject({ ok: false });
  // A second refusal doesn't list a project twice.
  expect(await l.stub.canStart(1, { projectId: "p1" })).toMatchObject({ ok: false });
  expect(await l.kv<string[]>("waiting")).toEqual(["p1", "p2", "p3"]);

  l.failing.add("p2");
  await setBudget({ weekLimitUsd: 10 });
  await l.stub.settingsChanged();
  await l.alarm();
  expect(l.released).toEqual(["p1", "p3"]);
  expect(await l.kv<string[]>("waiting")).toEqual(["p2"]);

  l.failing.delete("p2");
  l.clock.t += 15 * MIN;
  await l.alarm();
  expect(l.released).toEqual(["p1", "p3", "p2"]);
  expect(await l.kv<string[]>("waiting")).toEqual([]);
});

// A D1 that fails while `down.failing` is set.
function flakyDb(): { db: SqlDb; down: { failing: boolean } } {
  const down = { failing: true };
  const guard = () => {
    if (down.failing) throw new Error("D1 unavailable");
  };
  return {
    down,
    db: {
      ...db,
      async all<T>(sql: string, params: unknown[]) {
        guard();
        return db.all<T>(sql, params);
      },
      async first<T>(sql: string, params: unknown[]) {
        guard();
        return db.first<T>(sql, params);
      },
      async run(sql: string, params: unknown[]) {
        guard();
        return db.run(sql, params);
      },
    },
  };
}

test("reserve throws, and holds nothing, when D1 fails while the Ledger starts; the next call starts it", async () => {
  const l = await ledger(WED);
  const flaky = flakyDb();
  await runInDurableObject(l.stub, (ledger: Ledger) => {
    ledger.hooks.db = flaky.db;
  });

  // Called inside the object: a rejection over RPC is reported as unhandled.
  const thrown = await runInDurableObject(l.stub, (ledger: Ledger) =>
    ledger.reserve(0.1, { projectId: "p1" }).then(
      () => null,
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    ),
  );
  expect(thrown).toBe("D1 unavailable");
  expect(await l.kv("holds")).toBeUndefined();

  flaky.down.failing = false;
  expect(await l.stub.reserve(0.1, { projectId: "p1" })).toMatchObject({ ok: true });
});

test("the alarm re-arms after an internal error", async () => {
  const l = await ledger(WED);
  await l.stub.status();
  const flaky = flakyDb();
  await runInDurableObject(l.stub, (ledger: Ledger) => {
    ledger.hooks.db = flaky.db;
  });

  await l.alarm();

  // It failed (nothing recomputed), and the next one is armed.
  expect(await l.kv<number>("recomputedAt")).toBe(WED);
  expect(await l.alarmAt()).toBe(WED + 15 * MIN);
  flaky.down.failing = false;
  l.clock.t += 15 * MIN;
  await l.alarm();
  expect(await l.kv<number>("recomputedAt")).toBe(l.clock.t);
});

test("canStart refuses an estimate that would take spend plus holds past a limit, without holding", async () => {
  await seedCall(WEEK_START + 3600_000, 3);
  const l = await ledger(WED);
  expect(await l.stub.reserve(1, {})).toMatchObject({ ok: true });
  expect(await l.stub.canStart(0.9, { projectId: "p1" })).toEqual({ ok: true });
  expect(await l.stub.canStart(1, { projectId: "p1" })).toEqual({ ok: true }); // exactly fits
  expect(await l.stub.canStart(1.1, { projectId: "p1" })).toEqual({
    ok: false,
    limit: "week",
    spentUsd: 3,
    limitUsd: 5,
    resetsAt: WEEK_END,
    timezone: "UTC",
  });
  expect(await l.kv<string[]>("waiting")).toEqual(["p1"]);
  expect((await l.stub.status()).week.holdsUsd).toBe(1);

  await setBudget({ monthLimitUsd: 4.5 });
  await l.stub.settingsChanged();
  expect(await l.stub.canStart(0.6, {})).toMatchObject({ ok: false, limit: "month", limitUsd: 4.5 });
  expect((await l.stub.status()).week.holdsUsd).toBe(1);
});
