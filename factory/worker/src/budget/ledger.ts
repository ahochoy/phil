// The Ledger: one Durable Object (instance "factory") that keeps the factory's weekly and monthly budget.
// Every model call from every project asks it first (reserve), and tells it the real cost after (settle)
// or that the call failed (release). Calls are serialized through it, so parallel calls in different
// projects can't pass the check together.
//
// A limit is reached when what is spent plus what is held for calls in flight is at or over it. reserve
// refuses only then (an exempt reserve, classify_mention's, never), so a call is allowed even if its own
// estimate takes it past: the overrun is bounded by the calls already in flight. canStart, asked before a
// build or a triage pass starts, is stricter: it refuses when the estimate doesn't fit. A refused project
// goes on the waiting list, and is called back (ProjectAgent.budgetReleased) once neither limit is
// reached: by the alarm, at a period's reset, every 15 minutes, and at once after a limit is raised
// past spend (settingsChanged arms it for now).
//
// D1 stays the record. On start and on every alarm (at least every 15 minutes, and at each period
// boundary) spend is recomputed from model_calls, so a settle that never arrived is caught up; holds
// expire after MODEL_CALL_HOLD_MS like the RunAgent's.
//
// Storage (synchronous kv):
//   periods       { week, month }: each period's start, end, label and the timezone it runs in
//   spent         { week, month }: USD settled in each period
//   holds         id → { usd, who, expiresAt }
//   alerted       notification keys already sent this period
//   waiting       project ids refused and not yet released
//   recomputedAt  when spend was last recomputed from model_calls
import { DurableObject } from "cloudflare:workers";
import { DEFAULT_BUDGET, type BudgetSettings, getFactorySettings, spendSince } from "../db/budget";
import { type SqlDb, d1Sql } from "../db/sql";
import type { Env } from "../env";
import { type NotifyEvent, notificationKey, notifierFor, notify } from "../notify/notifier";
import { MODEL_CALL_HOLD_MS } from "../run/run-agent";
import { type Period, isValidTimezone, monthAt, weekAt } from "./periods";

export type Who = { projectId?: string; itemId?: string; runId?: string; chatId?: string };
export type Refusal = { limit: "week" | "month"; spentUsd: number; limitUsd: number; resetsAt: number; timezone: string };
export type LedgerReservation = { ok: true; id: string } | ({ ok: false } & Refusal);
export type LimitStatus = { spentUsd: number; limitUsd: number; holdsUsd: number; start: number; resetsAt: number; reached: boolean };
export type LedgerStatus = { week: LimitStatus; month: LimitStatus; timezone: string; reached: Refusal | null };

export type LedgerHooks = {
  now?(): number;
  notify?(e: NotifyEvent): Promise<unknown>;
  release?(projectId: string): Promise<void>;
  // Replaces the D1 wrapper, so tests can make it fail.
  db?: SqlDb;
};

type Limit = "week" | "month";
const LIMITS: Limit[] = ["week", "month"];
type LimitPeriod = Period & { timezone: string };
type Periods = Record<Limit, LimitPeriod>;
type Spent = Record<Limit, number>;
type Hold = { usd: number; who: Who; expiresAt: number };

// The alarm comes at least this often, to recompute spend and drop expired holds.
const ALARM_EVERY_MS = 15 * 60_000;
// The soonest an alarm is re-armed, so a boundary that couldn't be applied doesn't spin the alarm.
const MIN_ALARM_MS = 30_000;

const periodAt: Record<Limit, (nowMs: number, tz: string) => Period> = { week: weekAt, month: monthAt };

// The period after `old`, in `tz` (the setting at the reset). Periods never overlap or leave a gap: the
// new one starts where the old one ended. After a timezone change, a stretch at the reset that is still
// in the old period's calendar week (or month) in the new timezone joins the next one, so it gets no
// fresh limit of its own.
export function nextPeriod(limit: Limit, old: LimitPeriod, nowMs: number, tz: string): LimitPeriod {
  const at = periodAt[limit];
  let p = at(nowMs, tz);
  if (p.label <= old.label) p = at(p.end, tz);
  const first = at(old.end, tz);
  const contiguous = first.label === p.label || (first.label <= old.label && at(first.end, tz).label === p.label);
  return { start: contiguous ? old.end : p.start, end: p.end, label: p.label, timezone: tz };
}

const usd = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
const validLimit = (n: unknown, fallback: number) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : fallback);

// Settings are validated when saved; this only keeps a bad row from turning the limits off.
function sane(b: BudgetSettings): BudgetSettings {
  return {
    weekLimitUsd: validLimit(b.weekLimitUsd, DEFAULT_BUDGET.weekLimitUsd),
    monthLimitUsd: validLimit(b.monthLimitUsd, DEFAULT_BUDGET.monthLimitUsd),
    thresholds: Array.isArray(b.thresholds) ? b.thresholds.filter((t) => typeof t === "number" && t > 0 && t < 100) : DEFAULT_BUDGET.thresholds,
    timezone: typeof b.timezone === "string" && isValidTimezone(b.timezone) ? b.timezone : DEFAULT_BUDGET.timezone,
  };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class Ledger extends DurableObject<Env> {
  // Test seams.
  hooks: LedgerHooks = {};

  private budget: BudgetSettings | undefined;
  private ready: Promise<void> | undefined;
  // Settles that land while a recompute waits on D1, added on top of its result (they may or may not be
  // in it: counting them twice until the next recompute is the safe side).
  private readonly duringRecompute = new Set<Spent>();

  private get kv(): SyncKvStorage {
    return this.ctx.storage.kv;
  }

  private now(): number {
    return (this.hooks.now ?? Date.now)();
  }

  private get db(): SqlDb {
    return this.hooks.db ?? d1Sql(this.env.DB);
  }

  // ---------- RPCs ----------

  async reserve(estimateUsd: number, who: Who, opts?: { exempt?: boolean }): Promise<LedgerReservation> {
    await this.current();
    // From here to the hold's write nothing is awaited, so two calls can't both see the same room.
    const now = this.now();
    const refusal = this.reachedAt(now);
    if (refusal && !opts?.exempt) {
      this.addWaiting(who);
      return { ok: false, ...refusal };
    }
    const holds = this.liveHolds(now);
    const id = crypto.randomUUID();
    holds[id] = { usd: usd(estimateUsd), who, expiresAt: now + MODEL_CALL_HOLD_MS };
    this.kv.put("holds", holds);
    return { ok: true, id };
  }

  /** The call's real cost: added to both periods (even for a hold already gone), and the hold dropped. */
  async settle(holdId: string, actualUsd: number): Promise<void> {
    await this.current();
    const cost = usd(actualUsd);
    const spent = this.spent();
    this.kv.put("spent", { week: spent.week + cost, month: spent.month + cost } satisfies Spent);
    for (const d of this.duringRecompute) {
      d.week += cost;
      d.month += cost;
    }
    this.dropHold(holdId);
    this.checkAlerts();
  }

  /** The call failed: its hold is dropped, nothing is spent. */
  async release(holdId: string): Promise<void> {
    this.dropHold(holdId);
  }

  /** Whether work estimated at `estimateUsd` fits under both limits now. Holds nothing. */
  async canStart(estimateUsd: number, who: Who): Promise<{ ok: true } | ({ ok: false } & Refusal)> {
    await this.current();
    const now = this.now();
    const held = this.heldUsd(now);
    const estimate = usd(estimateUsd);
    const spent = this.spent();
    for (const limit of LIMITS) {
      const committed = spent[limit] + held;
      const limitUsd = this.limitUsd(limit);
      if (committed >= limitUsd || committed + estimate > limitUsd) {
        this.addWaiting(who);
        return { ok: false, ...this.refusal(limit) };
      }
    }
    return { ok: true };
  }

  async status(): Promise<LedgerStatus> {
    await this.current();
    const now = this.now();
    const held = this.heldUsd(now);
    const spent = this.spent();
    const periods = this.periods();
    const limit = (l: Limit): LimitStatus => ({
      spentUsd: spent[l],
      limitUsd: this.limitUsd(l),
      holdsUsd: held,
      start: periods[l].start,
      resetsAt: periods[l].end,
      reached: spent[l] + held >= this.limitUsd(l),
    });
    return { week: limit("week"), month: limit("month"), timezone: this.settings().timezone, reached: this.reachedAt(now) };
  }

  /**
   * The settings were saved: new limits and thresholds apply now (the timezone at the next reset).
   * Thresholds are checked against the new amounts. Waiting work is released by the alarm, armed for
   * now, if nothing is reached then: each release waits on that project's serial chain, which can take
   * minutes, and the request that saved the settings mustn't.
   */
  async settingsChanged(): Promise<void> {
    await this.ensure();
    this.budget = sane((await getFactorySettings(this.db, this.env.NOTIFY_DEFAULT_EMAIL)).budget);
    await this.current();
    this.checkAlerts();
    if ((this.kv.get<string[]>("waiting") ?? []).length > 0 && !this.reachedAt(this.now())) await this.ctx.storage.setAlarm(this.now());
  }

  /**
   * Applies a passed period boundary (alerts cleared, spend restarted), recomputes spend from
   * model_calls, drops expired holds, then releases waiting work if nothing is reached. Always re-arms.
   */
  override async alarm(): Promise<void> {
    try {
      await this.ensure();
      this.budget = sane((await getFactorySettings(this.db, this.env.NOTIFY_DEFAULT_EMAIL)).budget);
      this.rollPeriods(this.now());
      await this.recompute();
      this.kv.put("holds", this.liveHolds(this.now()));
      this.checkAlerts();
      await this.releaseIfFree();
    } catch (err) {
      // For Phil's developers; the next alarm tries again.
      console.error("ledger.alarm_failed", { error: message(err) });
    } finally {
      await this.scheduleAlarm();
    }
  }

  // ---------- State ----------

  // Loads the settings and, on the first call, the periods; recomputes spend on every start. A failed
  // start is tried again by the next call.
  private ensure(): Promise<void> {
    this.ready ??= this.start().catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  private async start(): Promise<void> {
    this.budget = sane((await getFactorySettings(this.db, this.env.NOTIFY_DEFAULT_EMAIL)).budget);
    if (!this.kv.get<Periods>("periods")) {
      const now = this.now();
      const tz = this.budget.timezone;
      this.kv.put("periods", { week: { ...weekAt(now, tz), timezone: tz }, month: { ...monthAt(now, tz), timezone: tz } } satisfies Periods);
      this.kv.put("spent", { week: 0, month: 0 } satisfies Spent);
    }
    await this.recompute();
    if ((await this.ctx.storage.getAlarm()) === null) await this.scheduleAlarm();
  }

  // Ready, and in the current periods: a boundary the alarm hasn't applied yet is applied here (the alarm,
  // due already, releases waiting work).
  private async current(): Promise<void> {
    await this.ensure();
    if (this.rollPeriods(this.now())) await this.recompute();
  }

  private settings(): BudgetSettings {
    return this.budget ?? DEFAULT_BUDGET;
  }

  private limitUsd(limit: Limit): number {
    return limit === "week" ? this.settings().weekLimitUsd : this.settings().monthLimitUsd;
  }

  private periods(): Periods {
    const periods = this.kv.get<Periods>("periods");
    if (!periods) throw new Error("ledger periods not loaded");
    return periods;
  }

  private spent(): Spent {
    return this.kv.get<Spent>("spent") ?? { week: 0, month: 0 };
  }

  // Moves each period whose end has passed to the next one, in the timezone set now, with its spend
  // restarted and its alerts cleared. Returns whether any moved.
  private rollPeriods(now: number): boolean {
    const periods = this.periods();
    const spent = this.spent();
    let alerted = this.kv.get<string[]>("alerted") ?? [];
    let moved = false;
    for (const limit of LIMITS) {
      if (now < periods[limit].end) continue;
      periods[limit] = nextPeriod(limit, periods[limit], now, this.settings().timezone);
      spent[limit] = 0;
      alerted = alerted.filter((k) => !k.startsWith(`budget:${limit}:`));
      moved = true;
    }
    if (!moved) return false;
    this.kv.put("periods", periods);
    this.kv.put("spent", spent);
    this.kv.put("alerted", alerted);
    return true;
  }

  // Spend in each period from model_calls (the record), plus any settle that lands while D1 answers.
  private async recompute(): Promise<void> {
    const periods = this.periods();
    const during: Spent = { week: 0, month: 0 };
    this.duringRecompute.add(during);
    try {
      const db = this.db;
      const [week, month] = await Promise.all([spendSince(db, periods.week.start), spendSince(db, periods.month.start)]);
      // A period that moved meanwhile keeps what its own reset wrote.
      const latest = this.periods();
      const spent = this.spent();
      if (latest.week.start === periods.week.start) spent.week = week + during.week;
      if (latest.month.start === periods.month.start) spent.month = month + during.month;
      this.kv.put("spent", spent);
      this.kv.put("recomputedAt", this.now());
    } finally {
      this.duringRecompute.delete(during);
    }
  }

  private liveHolds(now: number): Record<string, Hold> {
    const holds = this.kv.get<Record<string, Hold>>("holds") ?? {};
    return Object.fromEntries(Object.entries(holds).filter(([, h]) => h.expiresAt > now));
  }

  private heldUsd(now: number): number {
    return Object.values(this.liveHolds(now)).reduce((sum, h) => sum + h.usd, 0);
  }

  private dropHold(id: string): void {
    const holds = { ...this.kv.get<Record<string, Hold>>("holds") };
    if (!(id in holds)) return;
    delete holds[id];
    this.kv.put("holds", holds);
  }

  private refusal(limit: Limit): Refusal {
    const period = this.periods()[limit];
    return { limit, spentUsd: this.spent()[limit], limitUsd: this.limitUsd(limit), resetsAt: period.end, timezone: period.timezone };
  }

  // The one reached test: spent plus live holds at or over a limit. The week is reported first.
  private reachedAt(now: number): Refusal | null {
    const held = this.heldUsd(now);
    const spent = this.spent();
    for (const limit of LIMITS) if (spent[limit] + held >= this.limitUsd(limit)) return this.refusal(limit);
    return null;
  }

  private addWaiting(who: Who): void {
    if (!who.projectId) return;
    const waiting = this.kv.get<string[]>("waiting") ?? [];
    if (!waiting.includes(who.projectId)) this.kv.put("waiting", [...waiting, who.projectId]);
  }

  // ---------- Alerts and release ----------

  // Each threshold of each limit once per period and limit amount (the key holds both), and "reached" once.
  private checkAlerts(): void {
    const now = this.now();
    const held = this.heldUsd(now);
    const spent = this.spent();
    const periods = this.periods();
    const events: NotifyEvent[] = [];
    for (const limit of LIMITS) {
      const limitUsd = this.limitUsd(limit);
      const periodLabel = periods[limit].label;
      for (const percent of this.settings().thresholds) {
        if (spent[limit] >= (limitUsd * percent) / 100) events.push({ kind: "budget_threshold", limit, periodLabel, limitUsd, percent, spentUsd: spent[limit] });
      }
      if (spent[limit] + held >= limitUsd) {
        events.push({ kind: "budget_reached", limit, periodLabel, limitUsd, spentUsd: spent[limit], resetsAt: periods[limit].end, timezone: periods[limit].timezone });
      }
    }
    const alerted = this.kv.get<string[]>("alerted") ?? [];
    const fresh = events.filter((e) => !alerted.includes(notificationKey(e)));
    if (fresh.length === 0) return;
    this.kv.put("alerted", [...alerted, ...fresh.map(notificationKey)]);
    for (const e of fresh) this.send(e);
  }

  // Sending never blocks or fails the call that raised the alert.
  private send(e: NotifyEvent): void {
    try {
      const sending = this.hooks.notify ? this.hooks.notify(e) : notify(notifierFor(this.env), e);
      this.ctx.waitUntil(Promise.resolve(sending).catch((err) => console.error("ledger.notify_failed", { error: message(err) })));
    } catch (err) {
      console.error("ledger.notify_failed", { error: message(err) });
    }
  }

  // While neither limit is reached, calls back each waiting project. One that can't be reached stays on
  // the list for the next alarm; the others come off it.
  private async releaseIfFree(): Promise<void> {
    const release = this.hooks.release ?? ((projectId: string) => this.env.PROJECT_AGENT.getByName(projectId).budgetReleased(projectId));
    for (const projectId of this.kv.get<string[]>("waiting") ?? []) {
      if (this.reachedAt(this.now())) return;
      const waiting = this.kv.get<string[]>("waiting") ?? [];
      // Released meanwhile by a concurrent pass.
      if (!waiting.includes(projectId)) continue;
      // Off the list before the call: a refusal during the project's own resume puts it back.
      this.kv.put("waiting", waiting.filter((p) => p !== projectId));
      try {
        await release(projectId);
      } catch (err) {
        console.error("ledger.release_failed", { projectId, error: message(err) });
        this.addWaiting({ projectId });
      }
    }
  }

  private async scheduleAlarm(): Promise<void> {
    const now = this.now();
    let next = now + ALARM_EVERY_MS;
    const periods = this.kv.get<Periods>("periods");
    if (periods) next = Math.min(next, periods.week.end, periods.month.end);
    await this.ctx.storage.setAlarm(Math.max(next, now + MIN_ALARM_MS));
  }
}

export type LedgerPort = Pick<Ledger, "reserve" | "settle" | "release" | "canStart" | "status">;

// Defined in hold.ts, which the judge imports: this module pulls in cloudflare:workers, which the
// Node-bundled evals can't resolve.
export { ledgerFor } from "./hold";
