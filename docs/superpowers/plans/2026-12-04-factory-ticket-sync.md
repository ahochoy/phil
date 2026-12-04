# Factory ticket sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Linear and GitHub tickets follow Phil's work (status, labels, comments) through a per-ticket delivery queue, Phil respects changes made on the ticket, a 15-minute check catches missed PR merges and closes, and Stop becomes a deliberate act with a reason and a chosen ticket status.

**Architecture:** Every factory event writes the ticket changes it implies as rows in a new D1 table `ticket_updates` (status / add_label / remove_label / comment, with an idempotency key), in the same step as the state change. The ProjectAgent delivers them from its alarm: in order per ticket, compare-and-set for statuses, retries with backoff, failed rows set aside, one `ticket_sync_failed` email. A status update names a *step* (`building`, `pr_opened`, …); the project's mapping turns it into a status or, when the step has no status, a `phil-*` label, at delivery time. GitHub `pull_request` webhooks and a 15-minute check share one idempotent PR handler. New webhook cases (Linear moves and deletes) feed the ticket-side rules.

**Tech Stack:** Cloudflare Workers, Durable Objects (ProjectAgent, RunAgent), D1, vitest with `@cloudflare/vitest-plugin` (worker), React 19 + Mantine 9 + react-router (web), zod.

**Spec:** `docs/superpowers/specs/2026-12-04-factory-ticket-sync-design.md`

## Global Constraints

- Repo files are edited with Edit/Write only. No sed, scripts or heredocs that write repo files. Never bypass hooks.
- Commit by writing the message to `/Users/hochoy/Code/phil/.git/phil-commit-msg.txt` with Write, then `git commit -F .git/phil-commit-msg.txt` from the repo root. Plain-English subject starting `Factory: `; the message ends with a blank line and `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Stage only the task's own files (never `.playwright-mcp/` or `.superpowers/`). Never read `.env`.
- Stay on branch `factory-ticket-sync`. No push, no deploy, no remote D1 migration, no `terraform plan`/`apply`, no `-m live` or `-m bench` evals.
- Commands: one worker test file `cd factory/worker && npx vitest run <file>`; worker typecheck `cd factory/worker && npx tsc --noEmit`; one web test file `cd factory/web && npx vitest run <file>`; web typecheck `npm run typecheck -w web` from `factory/`; full suite `npm test` from `factory/`.
- **Builds never wait on Linear or GitHub.** RunAgent and builds only enqueue rows; only the ProjectAgent's delivery calls ticket APIs for sync. Phil never merges and never closes a PR. The PR body keeps "refs", never closing keywords (`run/github-pr.ts` unchanged).
- Labels: `phil-building`, `phil-pr`, `phil-failed` (created on first use: Linear's `addLabel` already creates, GitHub creates on add). "Phil's step labels" = these three.
- Mapping defaults (used until a project saves its own): Linear "starts building" = the first `started` state by position; "PR opened" = the first `started` state whose name contains `review` (case-insensitive), else no status; "PR merged" = the first `completed` state. GitHub: building none, PR opened none, PR merged `closed`. Failure default: status **keep**, label **on**, comment **on**.
- Working item states (Stop dialog applies): `triaging`, `checking`, `waiting`, `ready`, `building`, `pr_open`. New terminal state `merged`.
- Backoff: **1, 5, 15, 60 minutes, then hourly**; an update is marked failed after **27** attempts (about 24 h). Retryable: HTTP **408, 429, 5xx**, network errors, Linear GraphQL `extensions.code === "RATELIMITED"`, and GitHub **403 with `retry-after` or `x-ratelimit-remaining: 0`** (GitHub's rate limit). Any other 4xx, a GraphQL error, `ChangeRefusedError` or `UnsupportedError` fails at once.
- PR safety check: every **15 minutes** per project while it has a Phil PR not yet recorded merged/closed. Linear team states cached per project for **1 hour**.
- Comment copy (exact):
  - `Started building.`
  - `Phil is waiting on you: <reason>\n\nAnswer in the factory: <itemUrl>`
  - `PR opened: <url>`
  - `PR merged: <url>`
  - `PR closed without merging: <url>. Needs a decision in the factory.` (item `pr_open`); `PR closed without merging: <url>.` (item stopped/dropped)
  - `Phil's build failed: <outcome>\n\nDetails: <itemUrl>`
  - `Retrying.`
  - Stop work: Andrew's reason, verbatim.
  - `Stopped because the ticket was moved to <status>. Retry in the factory to restart.`
  - `Stopped because the ticket was closed.` / `Stopped because the phil label was removed.`
  - `Didn't move this ticket to <target> because it was moved to <current>.`
  - `<itemUrl>` is `https://factory.philagent.dev/items/<itemId>`.

## Review Focus

1. **Linear's GitHub integration moves the ticket in the window between the PR being opened and the item becoming `pr_open`** (actor is an integration, item still `building`). Expect: no stop. Test in Task 8 (moves by a non-user actor to a non-closed state are ignored).
2. **Retry after a Stop or a stop-by-move.** The ticket sits in the status Andrew chose (or moved it to); the new run's "In Progress" write must go through, not be refused by compare-and-set. Test in Task 7 (stop sets the baseline) and Task 3 (delivery).
3. **A comment posted whose response was lost** (timeout after GitHub/Linear created it). The retry must find it and not post twice. Test in Task 3.
4. **A ticket deleted, or a mapped Linear state deleted, while updates are pending.** Deleted: pending updates are set aside without an email. Deleted state: the update fails at once (permanent), one email, later updates still go. Tests in Task 8 and Task 3.
5. **GitHub secondary rate limit (403 + `retry-after`)** must back off, not fail the update. Test in Task 2.

---

## File map

- Create `worker/migrations/0009_ticket_sync.sql`; `worker/src/db/ticket-updates.ts`.
- Create `worker/src/ticket-sync/mapping.ts` (defaults, labels), `worker/src/ticket-sync/delivery.ts` (the delivering job), `worker/src/ticket-sync/events.ts` (factory event → updates), `worker/src/ticket-sync/pr.ts` (PR handler and safety check).
- Modify `worker/src/db/repo.ts`, `worker/src/tickets/{types,linear,github}.ts`, `worker/src/webhooks.ts`, `worker/src/notify/notifier.ts`, `worker/src/db/budget.ts`, `worker/src/project-agent.ts`, `worker/src/builds.ts`, `worker/src/run/run-agent.ts`, `worker/src/run/steps.ts`, `worker/src/api.ts`, `worker/test/support/fake-ticket-adapter.ts`.
- Modify `web/src/api.ts`, `web/src/pages/ProjectForm.tsx`, `web/src/pages/ItemDetail.tsx`, `web/src/pages/Queue.tsx`, `web/src/pages/NotificationSettings.tsx`; create `web/src/components/StopWorkDialog.tsx`.
- Modify `infra/README.md`.

---

### Task 1: Migration 0009 and the update queue repo

**Files:**
- Create: `worker/migrations/0009_ticket_sync.sql`, `worker/src/db/ticket-updates.ts`
- Modify: `worker/src/db/repo.ts`
- Test: `worker/test/migrations.test.ts`, `worker/test/db/ticket-updates.test.ts`

**Interfaces:**
- Produces (repo.ts):
  - `ItemState` gains `"merged"`; `WORKING_STATES: ReadonlySet<ItemState>` (the six in Global Constraints).
  - `Item.ticketStatusBefore: string | null`, `Item.lastWrittenStatus: string | null` (status ids; settable through `setItem`).
  - `Run.prState: "open" | "merged" | "closed" | null`, `Run.prClosedAt: number | null` (settable through `updateRun`).
  - `findRunsByPr(db, repo: string, prNumber: number): Promise<Run[]>` — runs whose project's `repo` equals `repo` case-insensitively.
  - `openPrRuns(db, projectId: string): Promise<Run[]>` — one run per `pr_number` with `pr_number IS NOT NULL AND (pr_state IS NULL OR pr_state = 'open')`.
- Produces (ticket-updates.ts):
  - `type StatusStep = "building" | "pr_opened" | "pr_merged" | "previous" | "chosen"`
  - `type NewUpdate = { key: string } & ({ kind: "status"; step: StatusStep; statusId?: string } | { kind: "add_label" | "remove_label"; label: string } | { kind: "comment"; body: string })`
  - `type UpdateKind = NewUpdate["kind"]`; `type UpdateStatus = "pending" | "delivered" | "failed" | "superseded"`
  - `type TicketUpdate = NewUpdate & { id: string; projectId: string; itemId: string; ticketId: string; seq: number; status: UpdateStatus; attempts: number; nextAttemptAt: number; lastError: string | null; createdAt: number; deliveredAt: number | null }`
  - `enqueueStatements(item: Pick<Item, "id" | "projectId" | "externalId">, updates: NewUpdate[], now: number): { sql: string; params: unknown[] }[]` — `INSERT OR IGNORE` keyed on the unique `idempotency_key`, `seq` = per-ticket max + 1; each status row is followed by a statement that marks older (`seq` lower than that key's row) `pending`/`failed` status rows of the ticket `superseded`.
  - `enqueueTicketUpdates(db, item, updates, now): Promise<void>` — `db.batch(enqueueStatements(…))`.
  - `dueUpdates(db, projectId, now, limit): Promise<TicketUpdate[]>` — per ticket, its lowest-`seq` `pending` row, only if that row's `next_attempt_at <= now`.
  - `markDelivered(db, id, now)`, `markRetry(db, id, r: { attempts: number; nextAttemptAt: number; error: string })`, `markFailed(db, id, r: { attempts: number; error: string }): Promise<{ firstFailure: boolean }>` (true when the item had no other `failed` row), `supersedePending(db, projectId, ticketId): Promise<void>`.
  - `retryFailedUpdates(db, itemId, now): Promise<number>` — failed → pending, attempts 0, due now; returns the count.
  - `nextDueAt(db, projectId): Promise<number | null>`
  - `type SyncState = "in_sync" | "retrying" | "failed"`; `syncStates(db, projectId): Promise<Map<string, SyncState>>`, `syncStateOf(db, itemId): Promise<SyncState>` — failed if any `failed` row; retrying if any `pending` row with `attempts > 0`; else in sync.

- [ ] **Step 1: Write the failing tests**

`test/migrations.test.ts`: `test("0009 keeps items and runs, allows merged, backfills pr_state")` — restore items as 0005 declared it with a `pr_open` item and a `pr_open` run with `pr_number = 7`, re-run 0009's queries (the existing pattern), assert the item survives with `ticket_status_before` null, `UPDATE items SET state = 'merged'` succeeds and `'other'` fails the CHECK, the run has `pr_state = 'open'`, and `item_events`/`runs` rows survive.

`test/db/ticket-updates.test.ts`:
```ts
test("updates for one ticket get seq 1, 2, 3; another ticket starts at 1");
test("enqueueing the same key twice adds one row");
test("a newer status supersedes older pending and failed status rows of the ticket, not comments or labels");
test("replaying an older status key does not supersede a newer one");
test("dueUpdates returns only each ticket's first pending row, and none while that row waits for next_attempt_at");
test("a failed row is skipped: the ticket's next pending row is due");
test("markFailed reports firstFailure only for the item's first failed row");
test("retryFailedUpdates makes failed rows pending, attempts 0, due now");
test("syncStateOf: failed beats retrying beats in_sync; an untried pending row is in_sync");
test("findRunsByPr matches the project repo case-insensitively; openPrRuns skips merged and closed");
```

- [ ] **Step 2: Run them to verify they fail.** `cd factory/worker && npx vitest run test/migrations.test.ts test/db/ticket-updates.test.ts` — FAIL (no 0009, module not found).

- [ ] **Step 3: Write migration 0009.** `PRAGMA defer_foreign_keys = true;` then rebuild `items` exactly as 0005 declares it plus `'merged'` in the state CHECK and `ticket_status_before TEXT`, `last_written_status TEXT`, copying rows and recreating `items_by_project`. `ALTER TABLE runs ADD COLUMN pr_state TEXT; ALTER TABLE runs ADD COLUMN pr_closed_at INTEGER; UPDATE runs SET pr_state = 'open' WHERE pr_number IS NOT NULL AND status = 'pr_open';`. Create `ticket_updates (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects (id), item_id TEXT NOT NULL REFERENCES items (id), ticket_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('status','add_label','remove_label','comment')), payload_json TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK (status IN ('pending','delivered','failed','superseded')), attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, delivered_at INTEGER)` with indexes `(project_id, status, next_attempt_at)`, `(project_id, ticket_id, seq)` and `(item_id, status)`.

- [ ] **Step 4: Implement `ticket-updates.ts` and the repo additions.**

- [ ] **Step 5: Run the tests to verify they pass**, then `npx vitest run` and `npx tsc --noEmit` in `factory/worker`. Expected: PASS (fix any test fixture that builds an `Item`/`Run` literal by adding the new fields).

- [ ] **Step 6: Commit** — "Factory: a ticket update queue, merged items and recorded PR states".

---

### Task 2: Ticket statuses, status writes, comment markers and error classes

**Files:**
- Modify: `worker/src/tickets/types.ts`, `worker/src/tickets/linear.ts`, `worker/src/tickets/github.ts`, `worker/test/support/fake-ticket-adapter.ts`, `worker/src/db/repo.ts` (`ProjectSettings.ticketSync`), `worker/src/api.ts` (`Settings` zod)
- Create: `worker/src/ticket-sync/mapping.ts`
- Test: `worker/test/tickets/linear.test.ts`, `worker/test/tickets/github.test.ts`, `worker/test/ticket-sync/mapping.test.ts`, `worker/test/api.test.ts`

**Interfaces:**
- Produces (types.ts):
  - `type StatusType = "triage" | "backlog" | "unstarted" | "started" | "completed" | "canceled"`; `type TicketStatus = { id: string; name: string; type: StatusType }`
  - `TicketAdapter` gains `listStatuses(): Promise<TicketStatus[]>`, `getStatus(externalId): Promise<TicketStatus>`, `setStatus(externalId, statusId): Promise<void>`, `hasComment(externalId, key: string, since: number): Promise<{ id: string } | null>`; `postComment(externalId, body, opts?: { key?: string })`.
  - `class TicketApiError extends Error { readonly status: number | null; readonly retryable: boolean }` — thrown by both adapters' HTTP helpers with today's messages unchanged (`GitHub <what> failed: <status>`, `Linear <what> failed: …`).
  - `isRetryable(err: unknown): boolean` — per Global Constraints; an unknown error (fetch rejection) is retryable.
- Produces (mapping.ts):
  - `type FailureSetting = { status: "keep" | "previous"; label: boolean; comment: boolean }`
  - `type TicketSyncSettings = { building: string | null; prOpened: string | null; prMerged: string | null; onFailure: FailureSetting }` (status ids; null = no status change, the step's label instead)
  - `PHIL_LABELS = { building: "phil-building", pr: "phil-pr", failed: "phil-failed" } as const`; `STEP_LABELS = Object.values(PHIL_LABELS)`
  - `defaultTicketSync(kind: SourceKind, statuses: TicketStatus[]): TicketSyncSettings`
  - `resolveTicketSync(project: Project, statuses: TicketStatus[]): { settings: TicketSyncSettings; saved: boolean }`
  - `failureSetting(project: Project): FailureSetting` — saved or the default (needs no statuses).
  - `ProjectSettings.ticketSync?: TicketSyncSettings`; api.ts `Settings` accepts it (ids: trimmed strings 1–200 chars or null).

Adapter behaviour:
- Linear `listStatuses`: `team(id: $teamId) { states { nodes { id name type position } } }`, sorted by `position`. `getStatus`: `issue(id) { state { id name type } team { id } project { id } }`; missing or out of scope → `TicketApiError(…, 404, false)`. `setStatus`: refuse (`ChangeRefusedError`) an id not in `listStatuses()`, then `issueUpdate(id, input: { stateId })`. `postComment` with a key sends `CommentCreateInput.id = await commentIdFor(key)`; `hasComment` queries `comment(id: commentIdFor(key))` and returns null on "not found". `commentIdFor(key: string): Promise<string>` (exported) — SHA-256 of `phil-sync:<key>`, first 16 bytes, version nibble 4 and variant `10xx`, formatted as a UUID.
- GitHub `listStatuses` returns `[{ id: "open", name: "Open", type: "unstarted" }, { id: "closed", name: "Closed", type: "completed" }]`; `getStatus` from the issue's `state`; `setStatus` PATCHes `{ state }` (`state_reason: "completed"` when closing); `postComment` with a key appends `\n\n<!-- phil-sync:<key> -->`; `hasComment` lists `/issues/<n>/comments?since=<ISO of since>&per_page=100` and finds the marker.

- [ ] **Step 1: Write the failing tests**

```ts
// mapping.test.ts
const LINEAR = [
  { id: "s-backlog", name: "Backlog", type: "backlog" }, { id: "s-todo", name: "Todo", type: "unstarted" },
  { id: "s-prog", name: "In Progress", type: "started" }, { id: "s-rev", name: "In Review", type: "started" },
  { id: "s-done", name: "Done", type: "completed" }, { id: "s-cancel", name: "Canceled", type: "canceled" },
] as const;
test("Linear defaults: first started, a started state named review, first completed", () => {
  expect(defaultTicketSync("linear", [...LINEAR])).toEqual({ building: "s-prog", prOpened: "s-rev", prMerged: "s-done", onFailure: { status: "keep", label: true, comment: true } });
});
test("no review state means no status change for PR opened");          // prOpened null
test("GitHub defaults close on merge only", () => {
  expect(defaultTicketSync("github", [])).toEqual({ building: null, prOpened: null, prMerged: "closed", onFailure: { status: "keep", label: true, comment: true } });
});
test("saved settings win and are reported as saved");
// linear.test.ts
test("listStatuses orders the team's states by position");
test("setStatus refuses a state that isn't the team's and sends issueUpdate with stateId otherwise");
test("postComment with a key sends a stable UUID-shaped id; hasComment finds it and returns null when Linear says not found");
test("a 429 or RATELIMITED GraphQL error is retryable; another GraphQL error is not");
// github.test.ts
test("setStatus closed PATCHes state closed with state_reason completed");
test("postComment with a key appends the hidden marker; hasComment finds it among comments since the time");
test("403 with retry-after is retryable; 403 without rate-limit headers and 404 and 422 are not; 502 is");  // Review Focus 5
// api.test.ts
test("PATCH project accepts settings.ticketSync and rejects an unknown failure status");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/worker && npx vitest run test/ticket-sync/mapping.test.ts test/tickets test/api.test.ts`

- [ ] **Step 3: Implement** the types, both adapters, `mapping.ts`, the settings type and zod, and the fake adapter (statuses list, per-ticket status, recorded `setStatus` calls, comments with keys, and an injectable error per method).

- [ ] **Step 4: Run to verify they pass**, then the full worker suite and `npx tsc --noEmit`.

- [ ] **Step 5: Commit** — "Factory: ticket adapters read and set statuses and post comments that can be found again".

---

### Task 3: Delivering updates, and the ticket_sync_failed email

**Files:**
- Create: `worker/src/ticket-sync/delivery.ts`
- Modify: `worker/src/notify/notifier.ts`, `worker/src/db/budget.ts` (`NotifyEventKind`, `EVENT_KINDS`), `worker/src/project-agent.ts`
- Test: `worker/test/ticket-sync/delivery.test.ts`, `worker/test/notify/notifier.test.ts`, `worker/test/project-agent.test.ts`

**Interfaces:**
- Consumes: Task 1 queue functions; Task 2 adapter methods, `isRetryable`, `resolveTicketSync`, `PHIL_LABELS`.
- Produces:
  - `NotifyEvent` gains `{ kind: "ticket_sync_failed"; itemId: string; title: string; ticketKey: string; updateId: string; error: string }`; key `item:<itemId>:sync_failed:<updateId>`; subject `Phil couldn't update the ticket: <title>`; text `Phil couldn't update <ticketKey> (<error>). Later updates carry on; press Retry sync on the item to send this one again.\n\nOpen it: <baseUrl>/items/<itemId>\n`. On by default.
  - `export const FACTORY_URL = "https://factory.philagent.dev"` and `itemUrl(itemId: string): string` in notifier.ts.
  - `type DeliveryDeps = { db: SqlDb; project: Project; adapter(): Promise<TicketAdapter>; statuses(): Promise<TicketStatus[]>; now(): number; notify(e: NotifyEvent): Promise<unknown> }`
  - `deliverDue(d: DeliveryDeps, limit = 25): Promise<void>` — never throws for one update's failure.
  - `retryDelayMs(attempts: number): number` — `[1, 5, 15, 60]` minutes, then 60 minutes; `MAX_ATTEMPTS = 27`.
  - ProjectAgent: `deliverTicketUpdates(projectId: string): Promise<void>` (serial chain; delivers due rows, then `scheduleNext`, so Task 5's PR check is armed by the same poke); `AgentHooks.notify?(e: NotifyEvent): Promise<unknown>`; private `ticketStatuses(project, fresh?: boolean): Promise<TicketStatus[]>` cached in storage `ticketStatuses` for 1 hour.

Status delivery (the algorithm the tests pin):
```
settings = resolveTicketSync(project, statuses).settings; item = getItem
target = building→settings.building | pr_opened→settings.prOpened | pr_merged→settings.prMerged
         | previous→item.ticketStatusBefore | chosen→payload.statusId
if target is null: add the step's label (building→phil-building, pr_opened→phil-pr), else nothing; delivered
current = adapter.getStatus
first = step is building and item.ticketStatusBefore is null  → set ticketStatusBefore = current.id
if current.id == target                → lastWrittenStatus = target; delivered
else if step is chosen or first        → write
else if step is pr_merged              → write unless current.type == "completed"
else if current.id == (lastWrittenStatus ?? ticketStatusBefore) → write
else → enqueue comment "Didn't move this ticket to <targetName> because it was moved to <currentName>." (key `<key>:refused`); delivered
write = setStatus(target); lastWrittenStatus = target
```
Comments: when `attempts > 0`, `hasComment(key, createdAt - 60_000)` first; posting records `comment_posted` with the comment id (the loop guard reads it). Errors: retryable and `attempts + 1 < MAX_ATTEMPTS` → `markRetry` with `now + retryDelayMs(attempts)`; else `markFailed`, and on `firstFailure` notify `ticket_sync_failed`.

ProjectAgent wiring: the alarm calls `deliverDue` for the project first, also while the project is paused (sync costs no model spend); `scheduleNext` also considers `nextDueAt`.

- [ ] **Step 1: Write the failing tests**

```ts
// delivery.test.ts (FakeTicketAdapter, seeded items and updates)
test("updates for one ticket go in seq order; another ticket's are not held up by a waiting one");
test("first building write records the previous status and moves the ticket", () => {
  // ticket in s-todo, item.ticketStatusBefore null → setStatus("s-prog"); item.ticketStatusBefore "s-todo", lastWrittenStatus "s-prog"
});
test("a status already in place is delivered without a write");
test("a ticket moved elsewhere is not written: one refusal comment, the update counts as delivered");
test("retry after a stop: lastWrittenStatus matches the ticket, so building writes again");        // Review Focus 2
test("pr_merged writes unless the ticket is already completed");
test("a step with no mapped status adds its label instead (phil-building, phil-pr)");
test("a 503 retries after 1, 5, 15 and 60 minutes, then hourly, and fails on the 27th attempt");
test("a 404 or an unknown state id fails at once; later updates for the ticket still go");      // Review Focus 4
test("one ticket_sync_failed email per failure episode, not per failed row");
test("a comment whose post timed out after landing is found by its key and not posted again"); // Review Focus 3
test("a delivered comment records comment_posted with its id");
// notifier.test.ts
test("ticket_sync_failed key and email link to the item");
// project-agent.test.ts
test("the alarm delivers due updates, also while the project is paused, and re-arms for the next due row");
test("team statuses are read once per hour");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/worker && npx vitest run test/ticket-sync/delivery.test.ts test/notify/notifier.test.ts test/project-agent.test.ts`

- [ ] **Step 3: Implement** `delivery.ts`, the notifier event, and the ProjectAgent RPC, alarm and schedule changes.

- [ ] **Step 4: Run to verify they pass**, then the full worker suite and `npx tsc --noEmit`.

- [ ] **Step 5: Commit** — "Factory: the ProjectAgent delivers ticket updates in order, retries them and emails a failure once".

---

### Task 4: Builds enqueue their ticket updates

**Files:**
- Create: `worker/src/ticket-sync/events.ts`
- Modify: `worker/src/run/run-agent.ts` (`applyStart`, `applyPause`, `finish`, `RunHooks`), `worker/src/run/steps.ts` (setup's inline comment), `worker/src/builds.ts` (`retryBuild`)
- Test: `worker/test/ticket-sync/events.test.ts`, `worker/test/run/run-agent.test.ts`, `worker/test/project-agent.test.ts`

**Interfaces:**
- Consumes: Task 1 `enqueueTicketUpdates`, `NewUpdate`; Task 2 `failureSetting`, `PHIL_LABELS`; Task 3 `itemUrl`, `ProjectAgent.deliverTicketUpdates`.
- Produces (events.ts, pure):
  - `buildStartedUpdates(runId): NewUpdate[]` — status `building` (key `run:<id>:start:status`), comment `Started building.` (`run:<id>:start:comment`).
  - `needsYouUpdates(runId, n: number, reason: string, itemId): NewUpdate[]` — one comment, key `run:<id>:pause:<n>`.
  - `prOpenedUpdates(runId, prUrl): NewUpdate[]` — remove `phil-building`, status `pr_opened`, comment `PR opened: <url>` (keys `run:<id>:pr:*`).
  - `buildFailedUpdates(runId, outcome, itemId, f: FailureSetting): NewUpdate[]` — status `previous` only when `f.status === "previous"`; add `phil-failed` when `f.label`; the failure comment when `f.comment` (keys `run:<id>:failed:*`).
  - `retryUpdates(itemId, attempt: number): NewUpdate[]` — remove `phil-failed`, comment `Retrying.` (keys `item:<id>:retry:<attempt>:*`).
  - `RunHooks.ticketUpdates?(projectId: string): Promise<void>` — default `env.PROJECT_AGENT.getByName(projectId).deliverTicketUpdates(projectId)`, inside `ctx.waitUntil`, failures logged only.

Wiring:
- `applyStart` (`fresh`, run running): enqueue `buildStartedUpdates` before `kv.delete("starting")`, then poke. Replays add nothing (keys).
- `applyPause`: compute `n` first, enqueue `needsYouUpdates(run.id, n, question)` before writing the `pauses`/`pauseFed` markers.
- `finish`: `pr_open` enqueues `prOpenedUpdates` behind a `prQueued` marker that replaces `prCommented` (the inline `comment(…, "PR opened: …")` goes); `failed` enqueues `buildFailedUpdates(…, failureSetting(project))` behind `failQueued`. Then poke. Also write `prState: "open"` with `prNumber`/`prUrl`.
- `steps.ts` setup: remove the `Started building.` comment and `startedComment`; delete `comment()` if nothing else calls it.
- `builds.retryBuild`: enqueue `retryUpdates(item.id, (latest?.attempt ?? 0) + 1)` in the same `db.batch` as the item's move to `ready` (write that UPDATE inline in the batch).

- [ ] **Step 1: Write the failing tests**

```ts
test("buildFailedUpdates honours each failure switch");            // keep+label+comment default → add_label + comment; previous → also status "previous"
test("a fresh start enqueues the building status and Started building. once, even when replayed");
test("each pause enqueues one waiting comment with the question and the item link");
test("an opened PR enqueues phil-building removal, the pr_opened status and PR opened: <url>, and no inline comment is posted");
test("a failed run enqueues per the project's failure setting");
test("Retry enqueues Retrying. and phil-failed removal with the item's move to ready");
test("the run agent never calls the ticket adapter for these");      // fake adapter records no calls during start/pause/finish
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/worker && npx vitest run test/ticket-sync/events.test.ts test/run/run-agent.test.ts test/project-agent.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, then the full worker suite and `npx tsc --noEmit`.
- [ ] **Step 5: Commit** — "Factory: builds record their ticket updates instead of commenting inline".

---

### Task 5: One PR handler and the 15-minute safety check

**Files:**
- Create: `worker/src/ticket-sync/pr.ts`
- Modify: `worker/src/project-agent.ts` (RPC, alarm, `scheduleNext`, `BUILD_ENDED` gains `merged`), `worker/src/builds.ts` (`refusePrRetry`), `worker/src/db/repo.ts` (`NeedsAttention` gains `"pr_closed"`, `attentionFrom`, `ATTENTION_KINDS`)
- Test: `worker/test/ticket-sync/pr.test.ts`, `worker/test/project-agent.test.ts`, `worker/test/repo.test.ts`

**Interfaces:**
- Consumes: Task 1 `findRunsByPr`, `openPrRuns`, `enqueueStatements`; Task 4 poke pattern; `PrClient.getPullRequest`.
- Produces:
  - `type PrEvent = { kind: "pr_closed"; deliveryId: string; repo: string; prNumber: number; prUrl: string; merged: boolean; branch: string }` (in `tickets/types.ts`; Task 6 parses it).
  - `prClosed(db: SqlDb, project: Project, pr: { number: number; url: string; merged: boolean }, now: number): Promise<"recorded" | "already" | "unknown">` — `unknown`: no run of the project has that PR; `already`: every such run's `pr_state` is final. Otherwise one `db.batch`: runs → `pr_state` merged/closed + `pr_closed_at`; the item and its updates as below (all keys `pr:<projectId>:<n>:*`, so a replay adds nothing).
    - merged: item `pr_open` → `merged` (`WHERE state = 'pr_open'`); any item state: remove the three step labels, status `pr_merged`, comment `PR merged: <url>`.
    - closed, item `pr_open`: add `phil-failed`, comment `PR closed without merging: <url>. Needs a decision in the factory.`, item event `pr_closed`. Item stopped/dropped/other: comment `PR closed without merging: <url>.` only.
  - `checkOpenPrs(db, project, github: PrClient, now): Promise<void>` — `getPullRequest` for each `openPrRuns`; a closed one goes through `prClosed`; one PR's failure is logged and doesn't stop the others.
  - ProjectAgent: `handlePrEvent(projectId: string, e: PrEvent): Promise<void>` (dedup by `recordDelivery("github", e.deliveryId)`, then `prClosed`, then deliver); the alarm runs `checkOpenPrs` when storage `prCheckAt <= now` and sets it to now + 15 min; `scheduleNext` arms `prCheckAt` when `openPrRuns` is non-empty and clears it otherwise.
  - `attentionFrom` returns `"pr_closed"` for a `pr_open` item whose latest of `pr_closed`/`retry_requested` is `pr_closed`.
  - `refusePrRetry` accepts `latest.prState === "closed"` without asking GitHub.

- [ ] **Step 1: Write the failing tests**

```ts
test("a merged PR moves a pr_open item to merged and enqueues label removal, pr_merged and PR merged: <url>");
test("a webhook and the safety check for the same merge record it once and enqueue one comment");
test("a PR closed without merging leaves the item pr_open, adds phil-failed, comments, and the item needs attention (pr_closed)");
test("Retry clears pr_closed attention");
test("a PR merged after its item was stopped or dropped still comments and enqueues pr_merged; the item keeps its state");
test("a PR closed after its item was dropped only comments PR closed without merging: <url>.");
test("the safety check runs every 15 minutes while a Phil PR is open, covers stopped and dropped items, and stops when none is left");
test("one PR lookup failing doesn't stop the others");
test("a PR number no run of the project has is unknown and changes nothing");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/worker && npx vitest run test/ticket-sync/pr.test.ts test/project-agent.test.ts test/repo.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, then the full worker suite and `npx tsc --noEmit`.
- [ ] **Step 5: Commit** — "Factory: merges and closes of Phil's PRs are recorded once, by webhook or a 15-minute check".

---

### Task 6: Webhooks for pull requests, Linear moves and deletes, and the setup guide

**Files:**
- Modify: `worker/src/tickets/types.ts` (`TicketEvent`), `worker/src/tickets/github.ts` (`parseGithubWebhook`), `worker/src/tickets/linear.ts` (`parseLinearWebhook`), `worker/src/webhooks.ts`, `infra/README.md`
- Test: `worker/test/tickets/github.test.ts`, `worker/test/tickets/linear.test.ts`, `worker/test/webhooks.test.ts` (fixtures under `worker/test/fixtures/{github,linear}`)

**Interfaces:**
- Consumes: Task 5 `PrEvent`, `ProjectAgent.handlePrEvent`; Task 1 `findRunsByPr`; Task 2 `TicketStatus`.
- Produces:
  - `TicketEvent.kind` gains `"moved" | "deleted"`; `TicketEvent.status?: TicketStatus` (set on Linear `moved` and `closed`).
  - `parseGithubWebhook(…): Promise<TicketEvent | PrEvent | null>` — accepts `pull_request` with action `closed` only, head branch starting `phil/`; `repo` lowercased; `merged` from `pull_request.merged`.
  - `parseLinearWebhook`: `Issue` `update` whose `stateId` changed between two non-closed states → `moved` with `data.state`'s id, name and type; `closed` also carries the new state; `Issue` `remove` → `deleted`. Priority stays closed/reopened > moved > labeled/unlabeled > edited.
  - `webhooks.ts`: a `PrEvent` routes through `findRunsByPr` to each distinct project's `handlePrEvent` (with `waitUntil`); no run → 202 and nothing logged.

README: GitHub App "Subscribe to events" adds **Pull request**; an "Upgrading for phase 3" paragraph (add the subscription; installations accept nothing new since Pull requests read & write is already granted); Linear's `Issue` resource type already delivers `remove`, nothing to add; deploy notes: remote D1 migration 0009, existing `pr_open` runs are backfilled `open` so the first check after deploy comments once on PRs merged before; troubleshooting entry for "Ticket sync failed" (the item's error, Retry sync, label/state permissions).

- [ ] **Step 1: Write the failing tests**

```ts
test("a merged pull_request on a phil/ branch parses to pr_closed with merged true");
test("pull_request opened, or closed on another branch, is ignored");
test("a Linear move from Todo to In Progress is moved with the new state");
test("a move into Done or Canceled is still closed, now carrying the state");
test("an Issue remove is deleted");
test("a pull_request webhook is routed to the project whose run has that PR in that repo, also for a Linear project");
test("a pull_request for a PR no run has is accepted and dropped");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/worker && npx vitest run test/tickets test/webhooks.test.ts`
- [ ] **Step 3: Implement**, then update `infra/README.md`.
- [ ] **Step 4: Run to verify they pass**, then the full worker suite and `npx tsc --noEmit`.
- [ ] **Step 5: Commit** — "Factory: webhooks for Phil's pull requests and for Linear moves and deletes".

---

### Task 7: Stop work with a reason and a chosen status

**Files:**
- Modify: `worker/src/builds.ts` (`stopRun` → `stopWork`), `worker/src/project-agent.ts` (RPCs, `retryBuild` for a never-built stopped item, `drop` clears `ticketStatusBefore`), `worker/src/api.ts`
- Test: `worker/test/project-agent.test.ts`, `worker/test/api.test.ts`

**Interfaces:**
- Consumes: Task 1 `WORKING_STATES`, `enqueueStatements`; Task 2 adapter statuses; Task 3 `ticketStatuses`, delivery.
- Produces:
  - `ticket-sync/events.ts`: `stopUpdates(itemId, stopId: string, s: { comment: string; statusId: string | null; writeStatus: boolean; keepInQueue: boolean }): NewUpdate[]` — status `chosen` when `writeStatus && statusId`; remove the three step labels; remove `phil` unless `keepInQueue`; the comment. Keys `item:<id>:stop:<stopId>:*`.
  - `type StopWork = { stopId: string; comment: string; statusId: string | null; writeStatus: boolean; keepInQueue: boolean; by: "user" | "ticket" }` — `stopId` is `crypto.randomUUID()` for a user's stop, the webhook's `deliveryId` for a stop by a ticket move.
  - `builds.stopWork(d: BuildDeps, projectId, itemId, s: StopWork): Promise<BuildResult>` — 404 unknown item; 409 `Only an item Phil is working on can be stopped` outside `WORKING_STATES`; ends a live run with reason `user`; one `db.batch`: item → `stopped` (keep) or `dropped` (and `ticketStatusBefore` null), `pendingSince`/`buildQueuedAt` null, `lastWrittenStatus = statusId` when `by === "ticket"`; item event `work_stopped` `{ by, statusId, keepInQueue }`; `stopUpdates`. Then deliver.
  - ProjectAgent: `stopWork(projectId, itemId, s: { reason: string; statusId: string | null; keepInQueue: boolean }): Promise<BuildResult>` — validates `statusId` against the ticket's statuses (409 `That isn't one of this ticket's statuses`; 502 when they can't be read), then `builds.stopWork` with `writeStatus: true, by: "user"`. `ticketStatusOptions(projectId, itemId): Promise<{ statuses: TicketStatus[]; defaultStatusId: string | null } | { error: string }>` — default `item.ticketStatusBefore ?? (await getStatus).id`. `ticketSyncOptions(projectId): Promise<{ statuses: TicketStatus[]; settings: TicketSyncSettings; saved: boolean } | { error: string }>`.
  - `retryBuild` on a `stopped` item with no runs revives it to `checking` (triage), not to a build.
  - API: `POST /api/items/:id/stop` body `z.strictObject({ reason: z.string().trim().min(1).max(2000), statusId: z.string().min(1).max(200).nullable(), keepInQueue: z.boolean() })`; `GET /api/items/:id/ticket-statuses`; `GET /api/projects/:id/ticket-sync`. Errors from the agent's `{ error }` → 502.

- [ ] **Step 1: Write the failing tests**

```ts
test("stopping a building item ends its run, drops the item and enqueues the chosen status, label removals incl. phil, and the reason");
test("Keep it in Phil's queue leaves the phil label and the item stopped, and Retry builds again");
test("stopping a triaging item with no run skips the run and still comments, sets the status and drops it");
test("stopping a pr_open item leaves the PR alone");
test("a stopped item that never built is retried through triage");
test("a status that isn't one of the ticket's is refused with 409; unreadable statuses are 502");
test("ticket-statuses defaults to the status before Phil started, else the current one");
test("POST stop without a reason is 400; a dropped or merged item is 409");
test("GET ticket-sync returns the team's statuses, the defaults and saved false for a project with none saved");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/worker && npx vitest run test/project-agent.test.ts test/api.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, then the full worker suite and `npx tsc --noEmit`.
- [ ] **Step 5: Commit** — "Factory: Stop work takes a reason and a ticket status, for any item Phil is working on".

---

### Task 8: Changes on the ticket while Phil works

**Files:**
- Modify: `worker/src/project-agent.ts` (`onEvent`, `onUnlabeled`, new `onMoved`, `onClosed`, `onDeleted`), `worker/src/ticket-sync/events.ts`
- Test: `worker/test/project-agent.test.ts`

**Interfaces:**
- Consumes: Task 5 `prClosed`; Task 6 `moved`/`deleted`/`status`; Task 7 `builds.stopWork`; Task 3 `ticketStatuses`, `resolveTicketSync`; Task 1 `supersedePending`.
- Produces: `ticketEndedUpdates(itemId, deliveryId, comment: string): NewUpdate[]` — remove `phil-building` and `phil-pr`, then the comment (keys `event:<deliveryId>:*`).

Rules (only for items in `WORKING_STATES`; others behave as today):
- `closed`: an item `pr_open` with a PR run, unless the new state's type is `canceled`, asks `github.getPullRequest` first: merged → `prClosed(merged)`, no stop; not merged → stop and drop as today. GitHub unreachable → item event `pr_check_failed` and storage `closedCheck:<itemId>`, which the next `checkOpenPrs` resolves the same way. Every stop-and-drop here enqueues `ticketEndedUpdates(…, "Stopped because the ticket was closed.")`.
- `deleted`: stop and drop as for closed; `supersedePending` for the ticket; nothing enqueued.
- `unlabeled` (phil): as today, plus `ticketEndedUpdates(…, "Stopped because the phil label was removed.")`.
- `moved` (Linear), only for items `building` or `pr_open`; untrusted actors are logged `untrusted_event` and ignored. Ignored, with item event `ticket_move_ignored`: the new state is `lastWrittenStatus`; it is the mapped status for the item's step (`building` → building, `pr_open` → PR opened); the actor is a bot or integration (`actor.isBot`); the item is `pr_open` and the type is `started`; the team's statuses can't be read. Otherwise `builds.stopWork` with `stopId: event.deliveryId`, `comment: "Stopped because the ticket was moved to <name>. Retry in the factory to restart."`, `statusId: <new id>`, `writeStatus: false`, `keepInQueue: true`, `by: "ticket"`.

- [ ] **Step 1: Write the failing tests**

```ts
test("closing a building ticket stops, drops and comments Stopped because the ticket was closed.");
test("a deleted ticket stops and drops with nothing enqueued, and its pending updates are set aside without an email"); // Review Focus 4
test("removing phil stops, drops and comments");
test("moving a building ticket back to Todo stops the build, keeps phil and the item retryable, and comments the status");
test("a move made by an integration while building is ignored");                                          // Review Focus 1
test("a move to the status Phil last wrote, or to the step's mapped status, is ignored");
test("a pr_open ticket moved to another started state is ignored");
test("a pr_open ticket moved to Done with its PR merged goes through the merge, not a stop");
test("a pr_open ticket moved to Done with its PR open is stopped and dropped");
test("a pr_open ticket moved to Canceled is dropped without asking GitHub");
test("GitHub unreachable on a Done move is settled by the next safety check");
test("moves of a triaging item are ignored; closing it still drops it with a comment");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/worker && npx vitest run test/project-agent.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, then the full worker suite and `npx tsc --noEmit`.
- [ ] **Step 5: Commit** — "Factory: Phil respects tickets closed, deleted, unlabelled or moved while it works, and says so".

---

### Task 9: Sync state on items and Retry sync

**Files:**
- Modify: `worker/src/db/repo.ts` (`listItemsWithAttention`), `worker/src/api.ts` (item detail, verb `sync`), `worker/src/project-agent.ts`
- Test: `worker/test/api.test.ts`, `worker/test/project-agent.test.ts`

**Interfaces:**
- Consumes: Task 1 `syncStates`, `syncStateOf`, `retryFailedUpdates`; Task 3 `deliverTicketUpdates`.
- Produces:
  - Queue items gain `syncState: SyncState`. `GET /api/items/:id` adds `sync: { state: SyncState; failed: { id: string; kind: UpdateKind; lastError: string | null; createdAt: number }[] }`.
  - `ProjectAgent.retrySync(projectId, itemId): Promise<BuildResult>` — 409 `Nothing to retry` when no row failed; else `retryFailedUpdates` and deliver.
  - `POST /api/items/:id/sync` → 200 `{ ok }`.

- [ ] **Step 1: Write the failing tests**

```ts
test("the queue and the item show in_sync, retrying and failed");
test("the item lists its failed updates with their errors");
test("Retry sync re-sends only the failed updates and the state returns to in_sync");
test("Retry sync with nothing failed is 409");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/worker && npx vitest run test/api.test.ts test/project-agent.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, then `npm test` from `factory/` and `npx tsc --noEmit` in `factory/worker`.
- [ ] **Step 5: Commit** — "Factory: items show their ticket sync state, with Retry sync".

---

### Task 10: Web — the project's Ticket sync section

**Files:**
- Modify: `web/src/api.ts`, `web/src/pages/ProjectForm.tsx`
- Test: `web/src/pages/ProjectForm.test.tsx`

**Interfaces:**
- Consumes: Task 7 `GET /api/projects/:id/ticket-sync`; Task 2 `settings.ticketSync` shape.
- Produces (web/src/api.ts): `TicketStatus`, `TicketSyncSettings` (mirroring the worker), `ProjectSettings.ticketSync?`, `api.getTicketSync(projectId): Promise<{ statuses: TicketStatus[]; settings: TicketSyncSettings; saved: boolean }>`.

The section shows on the edit page only, as the spec's sketch: legend `Ticket sync — <name> (Linear: <team or project>` / `GitHub: <repo>)`; three `NativeSelect`s (`Phil starts building`, `PR opened`, `PR merged`) listing the statuses plus `No status change` (value `""` → null); `When Phil's build fails:` radio `Keep as is` / `Return to previous status`, checkboxes `Add label "phil-failed"` and `Comment with the reason`. Pre-filled from the response. `settings.ticketSync` is sent only when the project had one saved or a field was changed (the `keepBudget` pattern). Statuses that can't be loaded: an inline `Alert` and the section disabled; the rest of the form still saves.

- [ ] **Step 1: Write the failing tests**

```ts
test("the edit page pre-fills Ticket sync from the defaults and saves nothing for it when untouched");
test("changing PR opened to No status change saves ticketSync with prOpened null");
test("a failure loading statuses shows an alert and still saves the rest of the form");
test("the new project page has no Ticket sync section");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/web && npx vitest run src/pages/ProjectForm.test.tsx`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, plus `npm run typecheck -w web` from `factory/`.
- [ ] **Step 5: Commit** — "Factory: Ticket sync settings on the project page".

---

### Task 11: Web — Stop dialog, sync badge, Retry sync and merged items

**Files:**
- Create: `web/src/components/StopWorkDialog.tsx`, `web/src/components/StopWorkDialog.test.tsx`
- Modify: `web/src/api.ts`, `web/src/pages/ItemDetail.tsx`, `web/src/pages/Queue.tsx`, `web/src/pages/NotificationSettings.tsx`
- Test: `web/src/pages/ItemDetail.test.tsx`, `web/src/pages/Queue.test.tsx`, `web/src/pages/NotificationSettings.test.tsx`

**Interfaces:**
- Consumes: Task 7 stop body and `GET /api/items/:id/ticket-statuses`; Task 9 `syncState`, `sync`, verb `sync`; Task 5 `merged`, `pr_closed`; Task 3 `ticket_sync_failed`.
- Produces (web/src/api.ts): `ItemState` gains `"merged"`; `NeedsAttention` gains `"pr_closed"`; `SyncState`; `QueueItem.syncState`; `ItemDetailResponse.sync`; `BuildVerb` gains `"sync"`; `api.getTicketStatuses(itemId)`; `api.stopWork(itemId, { reason, statusId, keepInQueue })`; `NOTIFY_EVENT_KINDS` gains `ticket_sync_failed` (label `Ticket sync failed`).
- `<StopWorkDialog itemKey opened onClose onStopped itemId />` — Mantine `Modal` titled `Stop work on <key>`: `Reason` (required, Stop disabled while blank), `Ticket status` select defaulting to `defaultStatusId`, checkbox `Keep it in Phil's queue`, buttons `Cancel` and `Stop work`; server 409/502 text shown in the dialog.

ItemDetail: every Stop button opens the dialog, and Stop shows for every working state (not only a live run). A `Ticket sync failed` red badge with the failed updates' errors and a `Retry sync` button; `Ticket sync retrying` yellow badge. `pr_closed` attention reads `PR closed without merging. Retry or stop.` A `merged` item shows its state and no Stop or Retry. Queue: the same two badges and the `merged` state.

- [ ] **Step 1: Write the failing tests**

```ts
test("Stop opens the dialog with the status before Phil started selected");
test("Stop work is disabled until a reason is typed, then posts reason, status and keepInQueue");
test("a 409 from stop shows its text in the dialog");
test("a triaging item offers Stop");
test("a failed sync shows the badge, the errors and Retry sync, which posts the sync verb");
test("the queue shows Ticket sync failed and retrying badges, and merged items");
test("notifications list Ticket sync failed");
```

- [ ] **Step 2: Run to verify they fail.** `cd factory/web && npx vitest run`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify they pass**, plus `npm run typecheck -w web` and `npm test` from `factory/`.
- [ ] **Step 5: Commit** — "Factory: Stop work dialog, ticket sync badges and Retry sync in the web app".
