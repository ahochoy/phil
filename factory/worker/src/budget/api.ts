// The settings screens' API: the factory budget, the email alerts, the notification log and the spend
// breakdown. Reached through handleApi (api.ts), so every route is already behind Access.
//
//   GET|PUT /api/settings/budget                 → 200 {budget}; 400 {error} when the values are out of range
//   GET|PUT /api/settings/notifications          → 200 {notifications}; 400 {error}
//   POST    /api/settings/notifications/test     → 200 {ok, error?}; sends to the saved address
//   GET     /api/notifications?limit=N           → 200 {notifications}, newest first; N is 1 to 100 (20 by default)
//   GET     /api/spend                           → 200 {status, month, week}
import { z } from "zod";
import { BadRequest, errorResponse, json, parse, readBody } from "../api";
import { type SpendBreakdown, getFactorySettings, listNotifications, putBudgetSettings, putNotificationSettings, spendBreakdown } from "../db/budget";
import { d1Sql } from "../db/sql";
import type { Env } from "../env";
import { describeError } from "../model/client";
import { type NotifierDeps, notifierFor, sendTest } from "../notify/notifier";
import type { LedgerStatus } from "./ledger";
import { isValidTimezone } from "./periods";

/** Test seams. */
export type BudgetApiDeps = { notifier?: (env: Env) => NotifierDeps };

const MAX_LIMIT_USD = 10_000;
const DEFAULT_NOTIFICATIONS_LIMIT = 20;
const MAX_NOTIFICATIONS_LIMIT = 100;

const Limit = z.number().gt(0, "must be more than 0").max(MAX_LIMIT_USD, `must be at most ${MAX_LIMIT_USD}`);
const BudgetBody = z.strictObject({
  weekLimitUsd: Limit,
  monthLimitUsd: Limit,
  // Strictly ascending is "unique and sorted": a list out of order is refused, never sorted for the user.
  thresholds: z
    .array(z.number().int("must be whole percentages").min(1, "must be 1 to 99").max(99, "must be 1 to 99"))
    .refine((t) => t.every((p, i) => i === 0 || p > t[i - 1]), "thresholds must be unique and in ascending order"),
  timezone: z.string().refine(isValidTimezone, "not a valid IANA timezone"),
});

const NotificationsBody = z.strictObject({
  enabled: z.boolean(),
  email: z.email().max(254),
  events: z.strictObject({
    budget_threshold: z.boolean(),
    budget_reached: z.boolean(),
    needs_you: z.boolean(),
    pr_opened: z.boolean(),
    build_failed: z.boolean(),
    // Newer than the settings page: a save that doesn't name it leaves it on (its default).
    ticket_sync_failed: z.boolean().default(true),
  }),
});

/** Handles the budget routes; null when the path isn't one of them. `segments` are the path's, without "api". */
export async function handleBudgetApi(request: Request, env: Env, segments: string[], deps: BudgetApiDeps = {}): Promise<Response | null> {
  const db = d1Sql(env.DB);
  const method = request.method;
  const allow = (...methods: string[]) => (methods.includes(method) ? null : errorResponse(405, "method not allowed"));
  const [head, sub, extra] = segments;

  if (head === "settings" && sub === "budget" && extra === undefined) {
    const refused = allow("GET", "PUT");
    if (refused) return refused;
    if (method === "PUT") {
      const budget = parse(BudgetBody, await readBody(request));
      await putBudgetSettings(db, budget);
      // The Ledger reads the limits now (not at its next alarm). The settings are saved either way; if it
      // can't be reached it picks them up at its next alarm.
      try {
        await env.LEDGER.getByName("factory").settingsChanged();
      } catch (err) {
        console.error("api.settings_changed_failed", { error: describeError(err) });
      }
    }
    return json(200, { budget: (await getFactorySettings(db, env.NOTIFY_DEFAULT_EMAIL)).budget });
  }

  if (head === "settings" && sub === "notifications" && extra === undefined) {
    const refused = allow("GET", "PUT");
    if (refused) return refused;
    if (method === "PUT") await putNotificationSettings(db, parse(NotificationsBody, await readBody(request)));
    return json(200, { notifications: (await getFactorySettings(db, env.NOTIFY_DEFAULT_EMAIL)).notifications });
  }

  if (head === "settings" && sub === "notifications" && extra === "test" && segments.length === 3) {
    const refused = allow("POST");
    if (refused) return refused;
    const { notifications } = await getFactorySettings(db, env.NOTIFY_DEFAULT_EMAIL);
    return json(200, await sendTest((deps.notifier ?? notifierFor)(env), notifications.email));
  }

  if (head === "notifications" && sub === undefined) {
    const refused = allow("GET");
    if (refused) return refused;
    const limit = parseLimit(new URL(request.url).searchParams.get("limit"));
    return json(200, { notifications: await listNotifications(db, limit) });
  }

  if (head === "spend" && sub === undefined) {
    const refused = allow("GET");
    if (refused) return refused;
    let status: LedgerStatus;
    try {
      status = await env.LEDGER.getByName("factory").status();
    } catch (err) {
      console.error("api.spend_status_failed", { error: describeError(err) });
      return errorResponse(503, "Couldn't reach the budget just now. Try again.");
    }
    const [month, week]: SpendBreakdown[] = await Promise.all([spendBreakdown(db, status.month.start), spendBreakdown(db, status.week.start)]);
    return json(200, { status, month, week });
  }

  return null;
}

// `limit=` is a plain integer from 1 to 100; absent means 20.
function parseLimit(raw: string | null): number {
  if (raw === null) return DEFAULT_NOTIFICATIONS_LIMIT;
  const limit = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_NOTIFICATIONS_LIMIT) {
    throw new BadRequest(`limit must be a whole number from 1 to ${MAX_NOTIFICATIONS_LIMIT}`);
  }
  return limit;
}
