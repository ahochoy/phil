# Factory: weekly and monthly budgets, spend totals, and notifications

Status: draft, 2026-12-03. Follows phase 2 (`2026-12-03-factory-run-to-pr-design.md`), live at `factory.philagent.dev`. Brief: `2026-11-30-software-factory-brief.md`, "Budgets" and "Cost visibility".

## Intent

The factory now spends money unattended: triage, readiness, chat and builds all call models on one OpenRouter key. The only limit today is a per-build budget ($5 by default). Nothing caps what the factory as a whole spends in a week or a month, nothing warns Andrew as spend climbs, and the only way to see totals is per item.

This adds one budget for the whole factory (one key, one wallet), with a weekly and a monthly limit. It also adds email alerts as spend crosses thresholds, a clean stop at the limit that says what it is waiting on, spend totals, and two settings screens: one for the budget and one for notifications. The aim is that Andrew can load work in the evening without worrying about a runaway bill, and see where the money went.

The first live build (HHA-137, $0.89) is the reference point: about 60% of it was the strong review (four Opus calls).

## Goals

- **One factory budget** covering every model call: builds (the sandbox's calls through the outbound handler), Phil's own judge calls (triage, readiness, plan, review) and chat. Decided by Andrew: one key, one wallet.
- **Two limits, both enforced:** a weekly limit and a monthly limit. Decided by Andrew: both, like the usage limits of harnesses such as Claude. First values $5 per week and $25 per month, editable on the settings screen. Whichever limit is reached first applies.
- **Alerts** by email as spend crosses set points of each limit: 40, 60, 80 and 90% by default, editable. Each alert is sent once per threshold, per limit, per period.
- **No new work near the limit:** a build doesn't start when its estimated cost would take either limit past 100%. The item stays queued with a reason.
- **At 100%, work stops** until Andrew raises the limit or the period resets. Builds in progress pause, triage waits, and chat answers with a short note. Phil says which limit was reached and when it resets. Raising the limit, or the reset, releases everything without a click.
- **Spend totals** for this week and this month: overall, per project, and per step and model. Item totals stay as they are.
- **A budget settings screen** for reviewing and setting the limits, thresholds and timezone, with current spend against each limit.
- **A notifications screen** for controlling which events are emailed and to which address, with a test email and a short log of what was sent.
- The per-build budget stays as it is, inside the factory budget.

## Non-goals

- Budgets per project (option C in the conversation; it can be added on top later).
- Rolling windows. Periods are calendar weeks and months.
- Notification channels other than email (Slack, push, SMS).
- Reducing what a build costs (for example a cheaper strong review). That's separate work; this design makes the cost visible.
- More than one user. The instance has one user behind Cloudflare Access.

## Anti-goals

- **Failing open.** If the budget can't be checked, model calls are refused, not allowed.
- **Silent stops.** Every stop on the budget says which limit, how much was spent, and when it resets, on the item, in chat and by email.
- **Alert spam.** One email per threshold per period, and a notification that fails to send is retried a few times, then logged, never re-sent in a loop.
- **A stop that needs a click to undo.** Raising a limit or a reset resumes paused work by itself.

## Constraints

- The phase 1 and 2 stack: a Cloudflare Worker, a ProjectAgent Durable Object per project, a RunAgent per build, D1 for state, LangGraph.js judge and chat calls through AI Gateway and OpenRouter, and the web app behind Access.
- Builds' model calls already hold an estimate before they go out (`RunAgent.reserveModelCall`), with the estimate from OpenRouter's price list (`model/prices.ts`), and record their real cost afterwards (`recordModelCall`). Phil's own calls only record afterwards.
- Every model call is recorded in `model_calls` with its cost and time, so totals are queries.
- Infrastructure is declared in Terraform where the provider supports it, with any manual step written in `infra/README.md`.
- Repo files are edited with Edit/Write only.

## Approaches

- **A. One budget keeper for the whole factory (chosen).** A single Durable Object (the Ledger) holds this period's spend and every model call's hold, approves or refuses each call from any project, and sends the alerts. Calls are serialized through it, so parallel calls in different projects can't pass the check together and overrun a $5 week. Limits and history stay in D1.
- **B. Database only.** Each check sums `model_calls` for the period. No new component, but two projects calling at once can both pass and overrun by a few dollars, which is a large share of a $5 week.
- **C. OpenRouter's own key limit.** OpenRouter can cap a key's spend per period. It can't pause a build cleanly, explain itself or alert at thresholds. Kept as an optional manual backstop, documented in the setup guide alongside A.

Andrew chose A, with C documented as a backstop.

## Design

### The Ledger

A Durable Object, `Ledger`, with one instance for the factory (`LEDGER.getByName("factory")`).

It holds:
- the budget settings (read from D1, refreshed when they change);
- the current week's and month's start, and spend so far in each (loaded by summing `model_calls` from the period start, then kept up to date as calls settle);
- the open holds (id, amount, who: project, item, run or chat, created at), each expiring after 10 minutes like the RunAgent's holds;
- which alerts were sent this period.

**When a limit counts as reached (a call made here).** Holds are worst-case estimates. A build call is held at its 32,000-token output cap (about $0.48 on Sonnet), and two can be in flight. Refusing a call whenever spend, plus holds, plus its estimate would pass the limit would stop work at about $3.50–4.50 of a $5 week. So a limit is **reached when spend plus open holds is at or over it**. A call is refused only then, and it's otherwise allowed even if its own estimate would take it past. The overrun is bounded by the calls already in flight, so the factory can end a period a little over its limit (typically well under $1). The settings screen says so next to the limits. The banner, the "limit reached" email, the stop messages and the release all use this one test: work is released when spend plus holds drops back under the limit, through a raise or a reset.

Its RPCs:
- `reserve(estimateUsd, who)` → `{ ok: true, id }`, or `{ ok: false, limit: "week" | "month", spentUsd, limitUsd, resetsAt }` when either limit is reached (above).
- `settle(holdId, actualUsd)` adds the real cost to both periods, drops the hold, and checks the alert thresholds.
- `release(holdId)` drops a hold whose call failed.
- `canStart(estimateUsd)` is the same test as `reserve` without holding anything, used before starting a build or a triage pass.
- `status()` returns spend, limits, holds total, reset times and whether either limit is reached (for the API and the screens).
- `settingsChanged()` reloads the settings, and if a reached limit is no longer reached, releases waiting work (below).

D1 stays the record. On start, and on an alarm at least every 15 minutes, the Ledger recomputes period spend from `model_calls`, so a settle that was lost (the Ledger unreachable after the call went out) is caught up. The same alarm is set for the next period boundary: at the reset it clears the period's alerts and releases waiting work.

**If the Ledger can't be reached (a call made here)**, the call doesn't go out (fail closed), but this isn't a budget stop. It's its own outcome, "unavailable", handled like today's "busy" refusal:
- The outbound handler answers 429 and Pi retries.
- A judge call raises a retryable error (not `FactoryBudgetError`), so the step's normal retry and backoff apply.
- Chat answers "Phil couldn't check the budget just now; try again in a moment."
- Triage backs off as for any failed pass.

Nothing pauses as `factory_budget` and nothing says the budget is reached unless the Ledger actually refused. Each case is logged for Phil's developers.

### Who reserves

Every model call holds money with the Ledger before it goes out, and settles after:

- **Builds:** `RunAgent.reserveModelCall` keeps its own per-run check (in-flight count and the run's budget) and then reserves with the Ledger. If the Ledger refuses, the run's hold is let go and the outbound handler answers 402, as for the run budget today. `recordAgentCall` settles both.
- **Phil's judge calls** (triage, readiness, plan, review, review_strong) and **chat** (converse, match_ticket, record_goal): a small wrapper around the model call reserves an estimate first, then settles with the cost `recordModelCall` stores, or releases on failure. These calls send no `max_tokens`, and this design doesn't add one (a cap could cut off a long strong review). The estimate is the input size at the model's input price plus 4,000 output tokens at its output price (a call made here). It's only a hold, and the settle corrects it. A judge call refused by the factory budget raises a distinct error (`FactoryBudgetError`), not the run's `BudgetReachedError`.
- **`classify_mention` is exempt from refusal (a call made here).** It's a tiny Haiku call (well under a cent). If it were refused, the mention would be dropped for good: today a failed classification writes `mention_failed` and the mention is lost, for example an answer to Phil's question. So it still reserves and settles, and counts toward spend and alerts, but it's never refused for the budget. The work the mention leads to (a readiness pass, a nudge to a run) goes through the normal checks and waits if the limit is reached.

### Starting work near the limit

- **Builds:** `pumpBuilds` asks `Ledger.canStart(estimate)` before turning the next queued item into a run. The estimate is the average cost of the factory's last 10 finished builds, or $1 when there are fewer than 3. If it doesn't fit, nothing starts. The item stays queued and shows "Waiting for budget: this week's $5.00 limit is nearly used (resets Monday)". The project is added to the Ledger's waiting list.
- **Triage and readiness:** a triage pass that is refused by the factory budget doesn't count as an error and doesn't back off or park the item. The item stays where it was, with the same reason shown, and the project goes on the waiting list.
- A build already running isn't stopped by `canStart`. It goes on until a call is refused (below).

### At the limit

- **A build in progress** whose call is refused pauses as it does on its own budget today, with a new pause kind, `factory_budget`. The item page shows "Paused: this week's budget ($5.00) is reached. It resets Monday 00:00, or raise the limit in Settings." There's no answer or raise button on the item, because the fix is in Settings. Stop still works.
- **Chat** answers a message that can't get a model call with a fixed reply (no model call): "The factory's weekly budget ($5.00) is reached, so I can't answer until it resets on Monday or the limit is raised in Settings."
- **Release:** when a limit is raised past current spend, or a period resets, the Ledger calls each project on its waiting list (`ProjectAgent.budgetReleased()`). The project resumes its `factory_budget`-paused runs (they go back to queued, as after a raised run budget), pumps builds, and re-arms the triage alarm for items that were waiting. A project that can't be reached stays on the list and is retried on the Ledger's next alarm.

### Periods

- The week starts Monday 00:00 and the month on the 1st at 00:00, both in the timezone set in Settings (an IANA name; default `UTC`).
- Spend counts in both periods at once. A call is in the period of the time it settles.
- Changing the timezone takes effect from the next reset. The current period keeps its start.

### Alerts and notifications

Events that can be emailed:

| Event | Default |
| --- | --- |
| Budget threshold crossed (each limit, each threshold) | on |
| Budget limit reached (week or month) | on |
| A build needs you (a question, its own budget, or a stop on the factory budget) | on |
| A pull request was opened | on |
| A build failed | on |

A `Notifier` module turns an event into an email (a plain subject and a short body with a link to the item or Settings) and sends it with Cloudflare Email Service. Each notification has a key (for example `budget:week:2026-12-01:5.00:80`, or `run:<id>:needs_you:<n>`). Budget keys include the limit's amount (a call made here), so raising or lowering a limit mid-period starts its alerts over against the new amount, "limit reached" included. A key that was already sent isn't sent again. A send that fails is retried up to 3 times with backoff, then logged as failed. Sending never blocks or fails the work that raised the event: it runs in `waitUntil` from the caller, or from the Ledger for budget alerts.

The address is the one set on the notifications screen. It defaults to the Access login email from Terraform (`access_email`), passed to the Worker as a var.

### Settings storage

Migration `0008_settings_and_notifications.sql` (it also rebuilds `runs`, whose CHECK on `question_kind` must allow `factory_budget`):
- `factory_settings`: one row (`id = 1`) holding JSON, which is the budget (week and month limits in USD, thresholds in percent, timezone) and the notifications (address, on or off, per-event switches). Missing fields take the defaults above.
- `notifications`: the log (id, key unique, kind, subject, status `sent` or `failed`, attempts, error, created_at, sent_at).
- An index on `model_calls (at)` for the period sums.

### API

All behind Access, like the rest of `/api`:
- `GET /api/settings/budget`, `PUT /api/settings/budget`. The PUT validates the input: limits are finite and positive (above 0, at most $10,000), thresholds are 1 to 99, unique and sorted, and the timezone is a valid IANA name. It then calls `Ledger.settingsChanged()`.
- `GET /api/settings/notifications`, `PUT /api/settings/notifications`, and `POST /api/settings/notifications/test`, which sends a test email straight away and returns whether it was sent.
- `GET /api/notifications?limit=20`: the log.
- `GET /api/spend`: for this week and this month, spend, limit, holds, reset time and whether reached; per project; and per step and model.

### Web

A **Settings** link in the header leads to two screens, `/settings/budget` and `/settings/notifications`. The project form keeps its per-build budget field.

Budget screen (text sketch; Andrew's visual design replaces the look):

```
Budget                                         Timezone [UTC        v]

This week   $3.42 of $5.00   ███████████░░░░   resets Mon 8 Dec 00:00
This month  $9.10 of $25.00  █████░░░░░░░░░░   resets Thu 1 Jan 00:00

Weekly limit  [$ 5.00 ]    Monthly limit [$ 25.00 ]
Alert at      [40] [60] [80] [90] %                          [Save]

Where it went (this month)
  householder-app        $8.70     builds $6.10 · triage $0.40 · chat $2.20
  phil                   $0.40
  By step: review_strong $4.10 · build $2.90 · chat $2.20 · …
```

Notifications screen:

```
Notifications

Email to  [andrew@…            ]   [Send test email]
[x] Email me

[x] Budget thresholds crossed
[x] Budget limit reached
[x] A build needs me
[x] A pull request was opened
[x] A build failed                                    [Save]

Recent
  3 Dec 21:14  Budget: this week at 80% ($4.00 of $5.00)      sent
  3 Dec 19:02  PR opened: HHA-137 …                           sent
```

The queue and item views show the waiting and paused reasons above. When either limit is reached, a banner across the top of every page says so, with a link to Settings.

### Infrastructure

- Cloudflare Email Service for sending: the binding in `wrangler.jsonc`, a sending address on `philagent.dev`, and whatever verification the service requires. Terraform declares what the provider supports, and the README covers the rest.
- The `Ledger` Durable Object: a wrangler migration (`v3`).
- `NOTIFY_DEFAULT_EMAIL` var from Terraform's `access_email`.
- README: the budget and notification screens, and **optional backstop**: set a weekly or monthly limit on the OpenRouter key itself (in OpenRouter's key settings) a little above the factory's limits, so a bug in the Ledger can't spend without bound.

## Testing

- Ledger unit tests:
  - a reserve is refused at either limit;
  - holds count against the limit;
  - holds expire;
  - settle and release;
  - recompute from `model_calls`;
  - period boundaries in a non-UTC timezone, Monday and the 1st included;
  - the timezone change applies from the next reset;
  - each alert is sent once per threshold;
  - `settingsChanged` releases waiting work;
  - unreachable means refused.
- Builds:
  - a call refused by the Ledger answers 402 and lets go of the run's hold;
  - the run pauses as `factory_budget`;
  - release resumes it;
  - `pumpBuilds` doesn't start a build that doesn't fit, and the estimate falls back to $1.
- Judge and chat:
  - a refused reserve raises `FactoryBudgetError`;
  - triage doesn't back off or park on it;
  - chat gives the fixed reply without a model call.
- Notifier:
  - dedupe by key;
  - retries, then logged as failed;
  - a send failure never fails the caller;
  - per-event switches and the master switch are respected.
- API validation for both settings PUTs, and the spend totals against seeded `model_calls`.
- Web: both screens load, save, and show validation errors; the limit banner.

## Calls made in this design (for review)

These were settled without asking Andrew, who asked for sensible defaults he can tune once it's live:
- A limit is reached when spend plus open holds is at or over it, so a period can end slightly over its limit.
- A Ledger that can't be reached is a retryable "unavailable", not a budget stop.
- Judge and chat calls are held at their input plus 4,000 output tokens, with no new `max_tokens`.
- `classify_mention` is counted but never refused, so mentions aren't lost.
- Budget alert keys include the limit amount, so a changed limit starts its alerts over.
- Calendar week (Monday) and month, in a timezone setting that defaults to UTC.
- The build start estimate is the average of the last 10 builds, or $1 when there are fewer than 3.
- Restarting a queued run (answered, released) also goes through `canStart`.
- Per-project totals join `model_calls` through items, chats and runs; no `project_id` column is added.

## What's left to the builder

- The Email Service binding and sending API details, from current Cloudflare docs.
- The exact wording of emails and reasons, within the meaning above.
- How the estimate wrapper fits LangChain's streaming chat calls.
- The exact shape of `/api/spend` and how the web caches it.
