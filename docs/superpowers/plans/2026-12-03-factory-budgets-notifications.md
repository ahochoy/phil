# Factory budgets and notifications Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One factory budget with weekly and monthly limits, enforced on every model call by a single Ledger Durable Object, with email alerts, spend totals and two settings screens.

**Architecture:** A `Ledger` Durable Object (one instance, `"factory"`) holds period spend and open holds and approves or refuses each model call; D1 stays the record (`model_calls`, plus new `factory_settings` and `notifications` tables). Builds reserve through `RunAgent.reserveModelCall`, Phil's judge and chat calls through a small hold wrapper; `pumpBuilds` and triage ask `canStart` first. A `Notifier` module emails events through Cloudflare Email Service, deduplicated by key. The web app gains `/settings/budget`, `/settings/notifications` and a limit banner.

**Tech Stack:** Cloudflare Workers, Durable Objects, D1, vitest with `@cloudflare/vitest-plugin` (worker), React 19 + Mantine 9 + react-router (web), zod, LangChain.js.

**Spec:** `docs/superpowers/specs/2026-12-03-factory-budgets-notifications-design.md`

## Global Constraints

- Repo files are edited with Edit/Write only. No sed, scripts or heredocs that write repo files. Never bypass hooks.
- Commit by writing the message to `/Users/hochoy/Code/phil/.git/phil-commit-msg.txt` with Write, then `git commit -F .git/phil-commit-msg.txt` from the repo root. Messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Stage only the task's own files (never `.playwright-mcp/` or `.superpowers/`).
- Work on a feature branch, not `main`. No push, no deploy, no remote D1 migration, no `terraform plan`/`apply`, no `-m live` or `-m bench` evals.
- Worker tests: `cd factory/worker && npx vitest run <file>`; full suite `npm test` from `factory/`. Web: `cd factory/web && npx vitest run` and `npm run typecheck -w web`.
- Defaults: week limit **$5.00**, month limit **$25.00**, thresholds **[40, 60, 80, 90]**, timezone **`UTC`**, every notification event **on**, email **on**, address defaults to `env.NOTIFY_DEFAULT_EMAIL`.
- A limit is **reached when spend + open holds ≥ limit**. Refuse a call only then; otherwise allow it even if its own estimate passes the limit. Banner, emails, stop messages and release all use this one test.
- Holds expire after **10 minutes** (reuse `MODEL_CALL_HOLD_MS` from run-agent's value). Ledger alarm at least every **15 minutes**, plus each period boundary.
- Week starts **Monday 00:00**, month on the **1st 00:00**, in the settings timezone. A timezone change takes effect at the next reset.
- Judge/chat hold estimate: input chars ÷ 2 as tokens at the input price, plus **4,000** output tokens at the output price. No `max_tokens` is added to any judge or chat call.
- Build start estimate: average `spent_usd` of the factory's last **10** ended runs, or **$1.00** when fewer than **3**.
- Ledger unreachable = **unavailable** (retryable), never a budget stop. Fail closed: the call doesn't go out.
- `classify_mention` reserves and settles but is **never refused**.
- Notification retries: up to **3** attempts, then logged `failed`. Sending never fails or blocks the caller (`waitUntil`).
- Budget notification keys include the limit amount: `budget:<week|month>:<YYYY-MM-DD period start>:<limit to 2dp>:<percent|reached>`.
- Settings validation: limits finite, > 0, ≤ 10,000; thresholds integers 1–99, unique, sorted ascending; timezone a valid IANA name (`Intl.DateTimeFormat` accepts it).
- Copy (exact meaning; wording may be tuned):
  - Item paused: `Paused: this week's budget ($5.00) is reached. It resets Monday 00:00, or raise the limit in Settings.`
  - Item waiting: `Waiting for budget: this week's $5.00 limit is nearly used (resets Monday).`
  - Chat refused: `The factory's weekly budget ($5.00) is reached, so I can't answer until it resets on Monday or the limit is raised in Settings.`
  - Chat unavailable: `Phil couldn't check the budget just now; try again in a moment.`
  ("this week"/"weekly"/"Monday" become "this month"/"monthly"/"the 1st" for the month limit.)

## Review Focus

1. **Ledger unreachable mid-build.** A sandbox call whose Ledger RPC throws must answer 429 and release the run's hold, never 402, and the run must not pause as `factory_budget`. Test in Task 6.
2. **Lost settle.** A call recorded in `model_calls` whose `settle` never arrived must still count after the Ledger's 15-minute recompute, and its hold must expire. Test in Task 4.
3. **A limit lowered below current spend.** `settingsChanged` with a lower limit must make status `reached` immediately and must not release anything; a later raise past spend releases. Test in Task 4.
4. **A project deleted or unreachable on the waiting list.** Release must keep it listed and retry on the next alarm, without blocking other projects' release. Test in Task 4.
5. **Month boundary on a Monday in a non-UTC timezone** (for example 2026-06-01 in `America/Los_Angeles`): both periods reset once, alerts for both clear, release happens once. Test in Task 2 (period maths) and Task 4 (alarm).

---

## File map

- Create `worker/migrations/0008_settings_and_notifications.sql` — settings, notifications log, `model_calls(at)` index, `runs` rebuild for `factory_budget`.
- Create `worker/src/db/budget.ts` — settings read/write with defaults, notification log, spend queries, build-cost average.
- Create `worker/src/budget/periods.ts` — pure period maths in a timezone.
- Create `worker/src/notify/notifier.ts` — event → email, dedupe, retries, switches.
- Create `worker/src/budget/ledger.ts` — the `Ledger` Durable Object.
- Create `worker/src/budget/hold.ts` — `withFactoryHold`, `FactoryBudgetError`, `FactoryBudgetUnavailableError`, refusal copy.
- Create `worker/src/budget/api.ts` — settings, notifications and spend routes.
- Modify `worker/src/env.ts`, `worker/src/index.ts`, `worker/wrangler.jsonc`, `worker/vitest.config.ts`.
- Modify `worker/src/db/repo.ts` (run question kind type), `worker/src/run/outbound.ts`, `worker/src/run/run-agent.ts`, `worker/src/run/steps.ts`, `worker/src/judge/judge.ts`, `worker/src/graphs/chat.ts`, `worker/src/builds.ts`, `worker/src/project-agent.ts`, `worker/src/api.ts`.
- Create `web/src/pages/BudgetSettings.tsx`, `web/src/pages/NotificationSettings.tsx`, `web/src/components/BudgetBanner.tsx` (+ tests). Modify `web/src/api.ts`, `web/src/App.tsx`, `web/src/pages/ItemDetail.tsx`, `web/src/pages/Queue.tsx`.
- Modify `infra/outputs.tf`, `infra/README.md`.

---

### Task 1: Migration 0008 and the budget repo

**Files:**
- Create: `worker/migrations/0008_settings_and_notifications.sql`
- Create: `worker/src/db/budget.ts`
- Modify: `worker/src/db/repo.ts` (`Run.questionKind`, `RunRow.question_kind` types)
- Test: `worker/test/migrations.test.ts`, `worker/test/db/budget.test.ts`

**Interfaces:**
- Produces:
  - `type BudgetSettings = { weekLimitUsd: number; monthLimitUsd: number; thresholds: number[]; timezone: string }`
  - `type NotifyEventKind = "budget_threshold" | "budget_reached" | "needs_you" | "pr_opened" | "build_failed"`
  - `type NotificationSettings = { enabled: boolean; email: string; events: Record<NotifyEventKind, boolean> }`
  - `type FactorySettings = { budget: BudgetSettings; notifications: NotificationSettings }`
  - `DEFAULT_BUDGET: BudgetSettings`
  - `getFactorySettings(db: SqlDb, defaultEmail: string): Promise<FactorySettings>` — missing row or fields take the defaults.
  - `putBudgetSettings(db, b: BudgetSettings): Promise<void>`, `putNotificationSettings(db, n: NotificationSettings): Promise<void>` — each replaces only its half of the JSON row.
  - `claimNotification(db, n: { key: string; kind: string; subject: string; now: number }): Promise<string | null>` — inserts a `pending` row; null when the key exists.
  - `finishNotification(db, id: string, r: { status: "sent" | "failed"; attempts: number; error: string | null; now: number }): Promise<void>`
  - `listNotifications(db, limit: number): Promise<NotificationLog[]>` with `NotificationLog = { id; key; kind; subject; status: "pending" | "sent" | "failed"; attempts; error: string | null; createdAt; sentAt: number | null }`
  - `spendSince(db, sinceMs: number): Promise<number>`
  - `spendBreakdown(db, sinceMs: number): Promise<{ byProject: { projectId: string | null; name: string | null; costUsd: number; bySteps: Record<string, number> }[]; byStepModel: { step: string; model: string; costUsd: number }[] }>` — project through `COALESCE(items.project_id, chats.project_id, runs.project_id)`.
  - `averageBuildCostUsd(db): Promise<number>` — mean `spent_usd` of the last 10 runs with `ended_at` not null, ordered by `ended_at` desc; `1` when fewer than 3.
  - `Run.questionKind: "ask" | "budget" | "factory_budget" | null`

- [ ] **Step 1: Write the failing tests**

In `test/migrations.test.ts`, add `test("0008 keeps runs and allows factory_budget")`: insert a run with `question_kind = 'budget'`, re-run migration 0008's queries per the file's existing pattern, assert the row survives with its values, `run_events` rows survive, and `UPDATE runs SET question_kind = 'factory_budget'` succeeds while `'other'` fails the CHECK.

In `test/db/budget.test.ts`:
```ts
test("settings default when no row", async () => {
  expect(await getFactorySettings(db, "me@example.com")).toEqual({
    budget: { weekLimitUsd: 5, monthLimitUsd: 25, thresholds: [40, 60, 80, 90], timezone: "UTC" },
    notifications: { enabled: true, email: "me@example.com", events: { budget_threshold: true, budget_reached: true, needs_you: true, pr_opened: true, build_failed: true } },
  });
});
test("putBudgetSettings keeps the notifications half, and the reverse");
test("claimNotification returns null for a key already claimed");
test("spendSince sums model_calls at or after the time");
test("spendBreakdown attributes calls through items, chats and runs; a call with none has projectId null");
test("averageBuildCostUsd is 1 with fewer than 3 ended runs, else the mean of the last 10");
```

- [ ] **Step 2: Run them to verify they fail**

Run: `cd factory/worker && npx vitest run test/migrations.test.ts test/db/budget.test.ts`
Expected: FAIL (no migration 0008, module not found).

- [ ] **Step 3: Write migration 0008**

`factory_settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at INTEGER NOT NULL)`; `notifications (id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, subject TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','sent','failed')), attempts INTEGER NOT NULL DEFAULT 0, error TEXT, created_at INTEGER NOT NULL, sent_at INTEGER)` with an index on `created_at`; `CREATE INDEX model_calls_by_at ON model_calls (at)`; rebuild `runs` exactly as 0005 declares it except `question_kind IN ('ask', 'budget', 'factory_budget')`, copying rows and recreating its indexes. `run_events` references `runs`: start with `PRAGMA defer_foreign_keys = true;` as D1 requires for table rebuilds. (The `pending` status is a builder call: it lets a key be claimed before sending.)

- [ ] **Step 4: Implement `worker/src/db/budget.ts` and widen the `questionKind` types in `repo.ts`**

- [ ] **Step 5: Run the tests to verify they pass**, then the whole worker suite (`npx vitest run`). Expected: PASS.

- [ ] **Step 6: Commit** — "Factory: settings, notification log and spend queries for the factory budget".

---

### Task 2: Periods in a timezone

**Files:**
- Create: `worker/src/budget/periods.ts`
- Test: `worker/test/budget/periods.test.ts`

**Interfaces:**
- Produces:
  - `type Period = { start: number; end: number; label: string }` — `label` is the local start date `YYYY-MM-DD` (used in notification keys).
  - `weekAt(nowMs: number, timezone: string): Period`, `monthAt(nowMs: number, timezone: string): Period`
  - `isValidTimezone(tz: string): boolean`

- [ ] **Step 1: Write the failing tests**

```ts
test("UTC week starts Monday 00:00", () => {
  const p = weekAt(Date.parse("2026-12-03T15:00:00Z"), "UTC"); // a Thursday
  expect(p).toEqual({ start: Date.parse("2026-11-30T00:00:00Z"), end: Date.parse("2026-12-07T00:00:00Z"), label: "2026-11-30" });
});
test("a Monday at 00:00 local is the start of its own week", () => {
  expect(weekAt(Date.parse("2026-11-30T00:00:00Z"), "UTC").start).toBe(Date.parse("2026-11-30T00:00:00Z"));
});
test("Los Angeles week and month use local midnight", () => {
  const t = Date.parse("2026-06-01T03:00:00Z"); // Sunday 31 May 20:00 PDT
  expect(weekAt(t, "America/Los_Angeles").label).toBe("2026-05-25");
  expect(monthAt(t, "America/Los_Angeles")).toEqual({ start: Date.parse("2026-05-01T07:00:00Z"), end: Date.parse("2026-06-01T07:00:00Z"), label: "2026-05-01" });
});
test("a week spanning a DST change ends at local midnight", () => {
  const p = weekAt(Date.parse("2026-11-04T12:00:00Z"), "America/New_York"); // DST ends Sun 1 Nov
  expect(p.start).toBe(Date.parse("2026-11-02T05:00:00Z"));
  expect(p.end).toBe(Date.parse("2026-11-09T05:00:00Z"));
});
test("isValidTimezone", () => { expect(isValidTimezone("Europe/London")).toBe(true); expect(isValidTimezone("Mars/Base")).toBe(false); });
```

- [ ] **Step 2: Run to verify they fail.** `npx vitest run test/budget/periods.test.ts` — FAIL, module not found.

- [ ] **Step 3: Implement** with `Intl.DateTimeFormat(…, { timeZone, hourCycle: "h23", year, month, day, weekday, hour, minute, second })` to read local parts. Local midnight of a local date → UTC ms: guess `Date.UTC(y, m, d)`, subtract the zone offset at the guess, then correct once with the offset at the result (handles DST). No date library.

- [ ] **Step 4: Run to verify they pass.**

- [ ] **Step 5: Commit** — "Factory: calendar week and month periods in a timezone".

---

### Task 3: Notifier and the email binding

**Files:**
- Create: `worker/src/notify/notifier.ts`
- Modify: `worker/src/env.ts`, `worker/wrangler.jsonc`, `worker/vitest.config.ts`
- Test: `worker/test/notify/notifier.test.ts`

Load the `cloudflare:cloudflare-email-service` skill first for the binding name, config shape and send call. Keep the binding behind `EmailSender` so tests never send.

**Interfaces:**
- Consumes: Task 1 `getFactorySettings`, `claimNotification`, `finishNotification`, `NotifyEventKind`.
- Produces:
  - `type NotifyEvent =`
    `| { kind: "budget_threshold"; limit: "week" | "month"; periodLabel: string; limitUsd: number; percent: number; spentUsd: number }`
    `| { kind: "budget_reached"; limit: "week" | "month"; periodLabel: string; limitUsd: number; spentUsd: number; resetsAt: number; timezone: string }`
    `| { kind: "needs_you"; runId: string; n: number; itemId: string; title: string; reason: string }`
    `| { kind: "pr_opened"; runId: string; itemId: string; title: string; prUrl: string }`
    `| { kind: "build_failed"; runId: string; itemId: string; title: string; outcome: string }`
  - `notificationKey(e: NotifyEvent): string` — budget keys per Global Constraints (`…:80`, `…:reached`); `run:<id>:needs_you:<n>`, `run:<id>:pr_opened`, `run:<id>:failed`.
  - `type EmailSender = (m: { to: string; subject: string; text: string }) => Promise<void>`
  - `type NotifierDeps = { db: SqlDb; send: EmailSender; defaultEmail: string; baseUrl: string; now(): number; sleep(ms: number): Promise<void> }`
  - `notify(d: NotifierDeps, e: NotifyEvent): Promise<"sent" | "failed" | "skipped" | "duplicate">` — never throws.
  - `sendTest(d: NotifierDeps, to: string): Promise<{ ok: boolean; error?: string }>` — no dedupe, logged with key `test:<uuid>`, kind `test`.
  - `notifierFor(env: Env): NotifierDeps` — real binding, `baseUrl = "https://factory.philagent.dev"`, backoff 1 s, 4 s.
- Env additions: the email binding (name from the skill, e.g. `EMAIL`), `NOTIFY_DEFAULT_EMAIL: string`, `NOTIFY_FROM: string` (`phil@philagent.dev`).

- [ ] **Step 1: Write the failing tests**

```ts
test("sends once per key; a repeat is a duplicate", ...)            // second notify → "duplicate", send called once
test("a failing send is tried 3 times, then logged failed", ...)  // send rejects; attempts 3; status "failed"; returns "failed"
test("a throwing database still returns, never throws", ...)       // db stub rejects → resolves "failed"
test("master switch off skips every event", ...)                   // "skipped", nothing logged
test("an event switched off is skipped", ...)                      // pr_opened off
test("budget keys include the limit amount", () => {
  expect(notificationKey({ kind: "budget_threshold", limit: "week", periodLabel: "2026-11-30", limitUsd: 5, percent: 80, spentUsd: 4.01 }))
    .toBe("budget:week:2026-11-30:5.00:80");
});
test("emails link to the item or to Settings", ...)                 // text contains `${baseUrl}/items/<id>` or `${baseUrl}/settings/budget`
```

- [ ] **Step 2: Run to verify they fail.**

- [ ] **Step 3: Implement** `notifier.ts`; add the binding and vars to `wrangler.jsonc` (`NOTIFY_DEFAULT_EMAIL` filled from the Terraform output in Task 10; leave `""` until then) and test values in `vitest.config.ts` bindings.

- [ ] **Step 4: Run to verify they pass**, then the full worker suite.

- [ ] **Step 5: Commit** — "Factory: notifier that emails factory events once each".

---

### Task 4: The Ledger Durable Object

**Files:**
- Create: `worker/src/budget/ledger.ts`
- Modify: `worker/src/env.ts` (`LEDGER: DurableObjectNamespace<Ledger>`), `worker/src/index.ts` (export), `worker/wrangler.jsonc` (binding `LEDGER`, migration `{ "tag": "v3", "new_sqlite_classes": ["Ledger"] }`)
- Test: `worker/test/budget/ledger.test.ts`

**Interfaces:**
- Consumes: Task 1 settings and `spendSince`; Task 2 `weekAt`, `monthAt`; Task 3 `notify`, `NotifyEvent`.
- Produces:
  - `type Who = { projectId?: string; itemId?: string; runId?: string; chatId?: string }`
  - `type Refusal = { limit: "week" | "month"; spentUsd: number; limitUsd: number; resetsAt: number; timezone: string }`
  - `type LedgerReservation = { ok: true; id: string } | ({ ok: false } & Refusal)`
  - `type LimitStatus = { spentUsd: number; limitUsd: number; holdsUsd: number; start: number; resetsAt: number; reached: boolean }`
  - `type LedgerStatus = { week: LimitStatus; month: LimitStatus; timezone: string; reached: Refusal | null }`
  - RPCs on `Ledger`: `reserve(estimateUsd: number, who: Who, opts?: { exempt?: boolean }): Promise<LedgerReservation>`, `settle(holdId: string, actualUsd: number): Promise<void>`, `release(holdId: string): Promise<void>`, `canStart(estimateUsd: number, who: Who): Promise<{ ok: true } | ({ ok: false } & Refusal)>`, `status(): Promise<LedgerStatus>`, `settingsChanged(): Promise<void>`.
  - `type LedgerPort = Pick<Ledger, "reserve" | "settle" | "release" | "canStart" | "status">` and `ledgerFor(env: Env): LedgerPort` (`env.LEDGER.getByName("factory")`).
  - Test seam `Ledger.hooks: { now?(): number; notify?(e: NotifyEvent): Promise<unknown>; release?(projectId: string): Promise<void> }`; default release calls `env.PROJECT_AGENT.getByName(projectId).budgetReleased(projectId)` (Task 7 adds it).

Behaviour, each point a test:
- Storage (synchronous kv, like RunAgent): `periods` `{ week: Period; month: Period }`, `spent` `{ week; month }`, `holds` `Record<id, { usd; who; expiresAt }>`, `alerted` (sent keys this period), `waiting` (project ids), `recomputedAt`.
- Lazy init on any call: settings from D1; if no `periods`, take `weekAt/monthAt(now, tz)` and recompute spend with `spendSince`.
- **Reached test:** `spent + liveHolds ≥ limit` for week or month (week reported first when both). `reserve` refuses only then, unless `exempt` (classify_mention). A refusal by `reserve` or `canStart` with `who.projectId` adds the project to `waiting`.
- `settle`: adds `actualUsd` to both periods' `spent`, drops the hold (unknown id still adds the cost), then checks thresholds: for each limit and each threshold `t` with `spent ≥ limit × t/100` and its key not in `alerted`, `notify` a `budget_threshold` (via `ctx.waitUntil`); when reached, a `budget_reached` once.
- Alarm: set to `min(now + 15 min, week.end, month.end)`. On fire: a passed boundary moves that period to `weekAt/monthAt(now, settings.timezone)` (the timezone change applies here), clears that limit's `alerted`, recomputes spend from `model_calls`; drops expired holds; then `releaseIfFree()`.
- `releaseIfFree()`: when neither limit is reached, call `hooks.release` for each waiting project; one that throws stays in `waiting`; others are removed.
- `settingsChanged()`: reload settings (limits and thresholds apply now; timezone at next boundary), re-check thresholds, then `releaseIfFree()`.

- [ ] **Step 1: Write the failing tests** (use `runInDurableObject(env.LEDGER.getByName(crypto.randomUUID()), …)` with hooks; seed `model_calls` through `recordModelCall`)

```ts
test("reserve is refused once spend plus holds reaches the week limit, with the reset time");
test("a reserve whose own estimate passes the limit is allowed while spend plus holds is under it");
test("the month limit refuses even when the week has room");
test("holds count against the limit and expire after 10 minutes");
test("settle adds the real cost and drops the hold; release drops it without cost");
test("exempt reserves are never refused but still count");
test("recompute from model_calls catches a settle that never arrived");             // Review Focus 2
test("each threshold alert is sent once per limit amount; raising the limit re-arms it");
test("budget_reached is sent once when the limit is reached");
test("the week resets at Monday 00:00 local: alerts clear, spend restarts, waiting projects are released");
test("a timezone change applies from the next boundary, not the current period");
test("a month boundary that is also a Monday resets both once");                    // Review Focus 5
test("settingsChanged with a limit below spend is reached and releases nothing; raising past spend releases"); // Review Focus 3
test("a project whose release throws stays waiting and is retried on the next alarm, others are released"); // Review Focus 4
test("canStart refuses an estimate that would take spend plus holds past a limit, without holding");
```
Note `canStart` is stricter than `reserve` on purpose: it refuses when `spent + holds + estimate > limit` (the spec's "doesn't fit"), so a build doesn't start that can't finish.

- [ ] **Step 2: Run to verify they fail.** `npx vitest run test/budget/ledger.test.ts`

- [ ] **Step 3: Implement `ledger.ts`, the binding and migration.**

- [ ] **Step 4: Run to verify they pass**, then the full worker suite.

- [ ] **Step 5: Commit** — "Factory: Ledger Durable Object holds the factory's weekly and monthly budget".

---

### Task 5: Hold wrapper for judge and chat calls

**Files:**
- Create: `worker/src/budget/hold.ts`
- Modify: `worker/src/judge/judge.ts` (`judge()` and `JudgeDeps`), `worker/src/graphs/chat.ts` (converse node), `worker/src/project-agent.ts` (`runDue`, mention path untouched beyond `exempt`)
- Test: `worker/test/budget/hold.test.ts`, additions to `worker/test/judge.test.ts`, `worker/test/graphs/chat.test.ts`, `worker/test/project-agent.test.ts`

**Interfaces:**
- Consumes: Task 4 `LedgerPort`, `ledgerFor`, `Refusal`, `Who`.
- Produces:
  - `class FactoryBudgetError extends Error { refusal: Refusal }`
  - `class FactoryBudgetUnavailableError extends Error {}`
  - `holdEstimateUsd(model: string, inputChars: number): number` — `ceil(inputChars / 2) × price.in + 4000 × price.out`, price `cachedPrice(model) ?? FALLBACK_PRICE`.
  - `withFactoryHold<T>(ledger: LedgerPort, h: { model: string; inputChars: number; who: Who; exempt?: boolean }, call: () => Promise<{ value: T; costUsd: number }>): Promise<T>` — reserve (an RPC throw becomes `FactoryBudgetUnavailableError`; a refusal `FactoryBudgetError`), run `call`, `settle` with its cost, or `release` if it throws; a failing settle/release is logged, not thrown.
  - `refusalText(r: Refusal, form: "paused" | "waiting" | "chat"): string` — the Global Constraints copy.
  - `JudgeDeps.ledger?: LedgerPort` (test seam; default `ledgerFor(deps.env)`).

Wiring:
- `judge()`: each attempt is one `withFactoryHold` (estimate from `call.prompt.length + call.input.length`, `who` from `deps.tag` plus `runId` and the project id, `exempt: call.step === "classify_mention"`); `recordModelCall` stays inside the wrapped call so its cost settles.
- Chat converse node: one hold per turn around `runToolLoop` (estimate from the prompt messages' text length), settled with `result.usage.costUsd`. `FactoryBudgetError` → `out.reply = refusalText(r, "chat")` with no model call and no failure log; `FactoryBudgetUnavailableError` → `out.error` = the unavailable copy. `match_ticket` and `record_goal` keep their existing catch-and-log.
- `ProjectAgent.runDue`: `FactoryBudgetError` from `runTriage` → append item event `budget_wait` with the refusal, clear `pendingSince`, store `budgetWait:<itemId>` in DO storage; no `triage_error`, no backoff, no park. `FactoryBudgetUnavailableError` stays on the normal error path.

- [ ] **Step 1: Write the failing tests**

```ts
// hold.test.ts
test("holdEstimateUsd uses input chars / 2 and 4,000 output tokens", () => {
  expect(holdEstimateUsd("unlisted/model", 2000)).toBeCloseTo(1000 * FALLBACK_PRICE.in + 4000 * FALLBACK_PRICE.out);
});
test("a refused reserve throws FactoryBudgetError and never calls the model");
test("a reserve that throws is FactoryBudgetUnavailableError");
test("a call that throws releases its hold; one that succeeds settles its cost");
// judge.test.ts
test("a judge call refused by the factory budget raises FactoryBudgetError");
test("classify_mention reserves as exempt");
// chat.test.ts
test("a refused converse turn answers with the fixed reply and makes no model call");
test("an unavailable ledger answers with the try-again error");
// project-agent.test.ts
test("triage refused by the factory budget records budget_wait and neither backs off nor parks");
```

- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement `hold.ts` and the wiring.**
- [ ] **Step 4: Run to verify they pass**, then the full worker suite (existing judge/chat tests need a stub ledger in their deps; add an always-ok `LedgerPort` to the test support).
- [ ] **Step 5: Commit** — "Factory: Phil's judge and chat calls hold money with the factory budget".

---

### Task 6: Builds reserve with the Ledger and pause as factory_budget

**Files:**
- Modify: `worker/src/run/outbound.ts`, `worker/src/run/run-agent.ts`, `worker/src/run/steps.ts`
- Test: `worker/test/run/outbound.test.ts`, `worker/test/run/sandbox-outbound.test.ts`, `worker/test/run/run-agent.test.ts`

**Interfaces:**
- Consumes: Task 4 `LedgerPort`, `Refusal`; Task 5 `FactoryBudgetError`, `FactoryBudgetUnavailableError`, `refusalText`.
- Produces:
  - `ModelCallReservation = { ok: true; id: string } | { ok: false; reason: "busy" | "budget" | "factory_budget" | "unavailable" }`
  - `Pause.kind: "ask" | "budget" | "factory_budget" | null`
  - `RunAgent.resumeFromFactoryBudget(): Promise<RunReply>` — a run `needs_you` with `questionKind === "factory_budget"` goes back to `queued` (as `raiseBudget` does, without changing the budget); otherwise refused.
  - `RunHooks.ledger?: LedgerPort`; `RunAgentStub.resumeFromFactoryBudget` in `builds.ts`.

Behaviour:
- `reserveModelCall`: after the run's own checks pass, reserve with the Ledger (`who: { projectId, itemId, runId }`). A refusal: release the run hold, store kv `factoryRefusal` (the `Refusal`), return `factory_budget`. A throw: release the run hold, return `unavailable`. The Ledger hold id is kept beside the run hold (`InFlightCall.ledgerId`); `recordAgentCall` settles it with `u.costUsd`, `releaseModelCall` releases it; the run hold's expiry also releases it.
- `outbound.ts`: `factory_budget` → 402 `{ error: { message: "Factory budget reached" } }`; `unavailable` → 429 `{ error: { message: "Budget check unavailable. Try again shortly." } }`.
- `steps.ts` `wait`: a failed round with kv `factoryRefusal` pauses `{ status: "needs_you", kind: "factory_budget", question: refusalText(r, "paused"), resume: "launch" }` with the same relaunch as today's budget pause; `launch` clears `factoryRefusal` with `budgetRefused`.
- `run-agent.ts` `fail()`: `FactoryBudgetError` pauses as `factory_budget` at the current step; `retryStep` doesn't retry it; `FactoryBudgetUnavailableError` is retried like any passing error.
- `applyPause`: feed line `p.question` for `factory_budget`.

- [ ] **Step 1: Write the failing tests**

```ts
// outbound.test.ts
test("a call the factory budget refuses answers 402 and sends nothing upstream");
test("an unavailable budget check answers 429, not 402");                           // Review Focus 1
// sandbox-outbound.test.ts (RunAgent outbound state)
test("a Ledger refusal releases the run's hold and records factoryRefusal");
test("a Ledger that throws releases the run's hold and reports unavailable");
test("recordAgentCall settles the Ledger hold with the call's cost");
// run-agent.test.ts
test("a round refused by the factory budget pauses as factory_budget with the reason");
test("a judge step refused by the factory budget pauses as factory_budget, not failed");
test("resumeFromFactoryBudget queues a factory_budget pause and refuses anything else");
```

- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, then the full worker suite.
- [ ] **Step 5: Commit** — "Factory: builds reserve with the factory budget and pause when it is reached".

---

### Task 7: Starting work near the limit, and release

**Files:**
- Modify: `worker/src/builds.ts`, `worker/src/project-agent.ts`
- Test: `worker/test/project-agent.test.ts` (builds are tested there), or `worker/test/builds.test.ts` if one exists by then

**Interfaces:**
- Consumes: Task 1 `averageBuildCostUsd`; Task 4 `LedgerPort.canStart`; Task 5 `refusalText`; Task 6 `resumeFromFactoryBudget`.
- Produces:
  - `BuildDeps.ledger: LedgerPort`
  - `ProjectAgent.budgetReleased(projectId: string): Promise<void>` — on the serial chain: for each run of the project `needs_you` with `questionKind === "factory_budget"`, call `resumeFromFactoryBudget`; then `pumpBuilds`; then for each storage key `budgetWait:<itemId>`, delete it and wake the item (`pendingSince = now`, re-arm the alarm). Throws if any step fails, so the Ledger keeps the project waiting.

Behaviour:
- `fillSlot`: before starting a queued run or turning a queued item into a run, `canStart(await averageBuildCostUsd(db), { projectId })`. Refused: nothing starts; append item event `budget_wait` (detail: the refusal and `refusalText(r, "waiting")`) unless that item's latest event is already `budget_wait`; the pump counts as settled (no retry backoff: the Ledger's release pumps again). A `canStart` that throws: nothing starts, `retryLater()`.
- The web reads the reason from the item's latest `budget_wait` event (Task 9).

- [ ] **Step 1: Write the failing tests**

```ts
test("pumpBuilds starts nothing when the estimate doesn't fit, and records budget_wait once");
test("the estimate is $1 with fewer than 3 finished builds");
test("a queued (answered) run also waits on canStart");
test("canStart throwing retries the pump later and starts nothing");
test("budgetReleased resumes factory_budget runs, pumps, and wakes budget-waiting items");
```

- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, then the full worker suite.
- [ ] **Step 5: Commit** — "Factory: work waits for the factory budget and resumes when it frees".

---

### Task 8: Run events emailed, and the API

**Files:**
- Create: `worker/src/budget/api.ts`
- Modify: `worker/src/api.ts` (delegate `/api/settings/*`, `/api/notifications`, `/api/spend`), `worker/src/run/run-agent.ts` (notify on pause and finish)
- Test: `worker/test/budget/api.test.ts`, `worker/test/run/run-agent.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3, 4.
- Produces (routes, all behind Access through `handleApi`):
  - `GET /api/settings/budget` → `200 { budget: BudgetSettings }`; `PUT` body `BudgetSettings` → `200 { budget }`, `400 { error }` on validation; then `Ledger.settingsChanged()`.
  - `GET /api/settings/notifications` → `200 { notifications: NotificationSettings }`; `PUT` same shape (email: `z.email()`, max 254) → `200`.
  - `POST /api/settings/notifications/test` → `200 { ok: boolean, error?: string }` (sends to the saved address).
  - `GET /api/notifications?limit=N` (1–100, default 20) → `200 { notifications: NotificationLog[] }`.
  - `GET /api/spend` → `200 { status: LedgerStatus, month: SpendBreakdown, week: SpendBreakdown }` with `SpendBreakdown` = Task 1's `spendBreakdown` result.
  - `RunHooks.notify?(e: NotifyEvent): Promise<unknown>`; default `notify(notifierFor(env), e)` inside `ctx.waitUntil`.

Run events (each once, behind the existing pause/finish markers):
- `applyPause`, inside the `pauseFed` block, for `ask`, `budget` and `factory_budget`: `needs_you` with `n` = a kv counter `pauses` incremented there, `reason` = the question.
- `finish`, behind the comment marker: `pr_opened` for `pr_open`, `build_failed` for `failed`.

- [ ] **Step 1: Write the failing tests**

```ts
test("PUT budget rejects 0, 10,001, non-finite limits, unsorted or duplicate thresholds, 0 or 100, and Mars/Base");
test("PUT budget saves, returns it, and tells the Ledger");
test("PUT notifications rejects a bad email and saves a good one");
test("POST test sends to the saved address and reports failure without throwing");
test("GET notifications returns the newest first, capped by limit");
test("GET spend totals seeded model_calls per project and per step and model");
test("a pause notifies needs_you once per pause; a PR opened and a failure notify once each");
```

- [ ] **Step 2: Run to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, then the full worker suite.
- [ ] **Step 5: Commit** — "Factory: settings, notifications and spend API; builds email when they need you, open a PR or fail".

---

### Task 9: Web screens, banner and reasons

**Files:**
- Create: `web/src/pages/BudgetSettings.tsx`, `web/src/pages/NotificationSettings.tsx`, `web/src/components/BudgetBanner.tsx`, with `.test.tsx` beside each
- Modify: `web/src/api.ts`, `web/src/App.tsx`, `web/src/pages/ItemDetail.tsx`, `web/src/pages/Queue.tsx`

**Interfaces:**
- Consumes: Task 8 routes and shapes; mirror the types in `web/src/api.ts` (`BudgetSettings`, `NotificationSettings`, `NotificationLog`, `LedgerStatus`, `SpendResponse`), plus `Run.questionKind` gains `"factory_budget"`.
- Produces: routes `/settings/budget`, `/settings/notifications`; header links "Settings" (to budget) beside the title; `<BudgetBanner />` above `<Routes>`, polling `/api/spend` every 60 s with `usePolling`.

Screens follow the spec's text sketches with Mantine components (`NumberInput`, `Select` of `Intl.supportedValuesOf("timeZone")`, `Progress`, `Checkbox`, `TextInput`, `Button`):
- Budget: this week and this month bars (spent of limit, reset time in the setting's timezone), limits, thresholds (comma or four inputs), timezone, Save; server `400` text shown under the form; note beside the limits: "Work already running can finish a call past the limit, so a period can end slightly over." Where it went (this month): per project with step split, then by step.
- Notifications: address, master switch, five event switches, Save, Send test email (shows sent / the error), Recent (date, subject, status).
- Banner when `status.reached` is set: "This week's budget ($5.00) is reached. Work resumes Monday 00:00, or raise the limit in Settings." linking to `/settings/budget`.
- ItemDetail: a `factory_budget` pause shows its question and Stop, with no answer or raise-budget box and no Retry; an item whose latest event is `budget_wait` shows the waiting text. Queue: the same waiting/paused reason as the item's status line.

- [ ] **Step 1: Write the failing tests** (use `web/src/test/utils.tsx` helpers as the existing page tests do)

```ts
test("budget screen loads settings and spend, saves, and shows a 400 error");
test("notifications screen saves switches and sends a test email");
test("the banner shows only when a limit is reached and links to Settings");
test("a factory_budget pause shows the reason and Stop, with no raise or answer box");
test("a budget_wait item shows the waiting reason in the queue and on the item");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/web && npx vitest run`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, plus `npm run typecheck -w web` and `npm run build -w web`.
- [ ] **Step 5: Commit** — "Factory: budget and notification settings screens, limit banner and waiting reasons".

---

### Task 10: Infrastructure and setup guide

**Files:**
- Modify: `infra/outputs.tf`, `infra/README.md`, `worker/wrangler.jsonc` (comments only beyond Task 3/4 entries)

- [ ] **Step 1:** Add Terraform output `notify_default_email` (value `var.access_email`, description "Goes in vars.NOTIFY_DEFAULT_EMAIL in worker/wrangler.jsonc."), and whatever Email Service resources the Cloudflare provider supports for the `philagent.dev` sending address (check the provider docs with ctx7; if none, README only). Don't run Terraform.
- [ ] **Step 2:** README: Email Service setup (sending address, verification), the `NOTIFY_DEFAULT_EMAIL` and `NOTIFY_FROM` vars, the Ledger migration `v3`, remote D1 migration 0008, the two screens, and the **optional backstop**: set a weekly or monthly limit on the OpenRouter key in OpenRouter's key settings a little above the factory's limits.
- [ ] **Step 3:** Run the full suite from `factory/`: `npm test`. Expected: PASS.
- [ ] **Step 4: Commit** — "Factory: setup guide for the factory budget, email and the OpenRouter backstop".
