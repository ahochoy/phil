# Factory phase 3: ticket sync

Status: draft, 2026-12-04. Follows phase 2 (`2026-12-03-factory-run-to-pr-design.md`) and the budgets work (`2026-12-03-factory-budgets-notifications-design.md`), both live at `factory.philagent.dev`. Brief: `2026-11-30-software-factory-brief.md`, phase 3.

## Intent

The factory is where Andrew works: he moves between projects there, and later by voice. Linear and GitHub issues stay the systems of record that everyone reads, including Andrew's own Linear dashboards and reports. They must reflect reality. The failure this phase removes is a ticket that looks untouched while Phil builds it, or looks active after work stopped, which leads to repeated or lost work.

Principle (Andrew's words): **the factory overcommunicates.** Where a status can't say something, Phil adds a label and a comment.

## Goals

1. Ticket status follows Phil's work: building → In Progress, PR opened → In Review, PR merged → Done, using a per-project status mapping.
2. Stopping work from the factory is a deliberate act with a reason and a chosen ticket status.
3. When Phil's build fails on its own, the ticket shows it (configurable; default: stay In Progress, flag, comment).
4. Changes made on the ticket while Phil works on it (moved, closed, cancelled, deleted, label removed) are respected and commented on.
5. Sync is reliable: updates are queued, retried, applied in order and never duplicated; a missed PR webhook is caught within about 15 minutes; a sync that keeps failing is visible in the factory and emailed.

## Non-goals

- Phil answering PR review comments or pushing fixes to its PR. That becomes its own phase.
- Changing the ticket's assignee, title or body.
- A periodic job that pushes the factory's view onto every ticket (it would undo Andrew's moves and fight Linear's GitHub integration).
- Batches and dependency order (phase 4).
- New ticket sources (Trello etc.).

## Anti-goals

- A ticket that says In Progress when work has been abandoned, or Todo while Phil is building.
- Fighting Andrew or another integration over a ticket's status (status flip-flopping).
- Duplicate comments or labels from retries.
- A build that waits on Linear or GitHub being up.
- Sync failures that happen silently.

## How it works today (relevant parts)

- Adapters (`worker/src/tickets/{linear,github}.ts`, interface in `tickets/types.ts`) can comment, add/remove labels, create tickets and update planning fields (priority, cycle, milestone, due date, labels). **Nothing sets a ticket's status.** Linear workflow states are never queried; `Ticket.state` is only open/closed.
- Phil comments "Started building." and "PR opened: <url>". The PR body deliberately uses "refs", not closing keywords, so merging doesn't move the ticket (`run/github-pr.ts`).
- Ticket events arrive by webhook: GitHub `issues` (labeled, unlabeled, closed, reopened, edited) and `issue_comment`; Linear `Issue` and `Comment`. Closing/cancelling or removing `phil` stops a build and drops the item; reopening revives it; editing wakes active items or nudges a running build. Status moves to non-closed states, deletes, and GitHub `pull_request` events are not received or handled.
- The PR URL/number lives on the run (`runs.pr_url`, `pr_number`), not the item.
- Linear tokens already have `read,write`. The GitHub App has Issues and Pull requests read & write but subscribes only to Issues and Issue comment.
- Andrew uses Linear's GitHub integration, which moves Linear tickets on PR events (the branch `phil/<key>` links the PR).

## Approaches considered

**A. Write at the moment it happens.** Each state change calls Linear/GitHub inline; webhooks only. Least code, instant. But an outage or rate limit loses the update or blocks the build, and a missed webhook (PR merged) is missed forever: the ticket silently drifts.

**B. A per-ticket delivery queue plus a PR safety check (chosen).** Each change is recorded as a desired ticket update; a background job delivers updates in order, retries, and skips what is already applied. A periodic check confirms the state of every open Phil PR. A sync status is visible per item. More work (a table, the delivery job, the check), but updates aren't lost, builds never wait, and failures are visible. Andrew chose B because trustworthy tickets are the point.

**C. Periodic full reconcile (rejected).** Push the factory's view onto every ticket on a timer. It would overwrite Andrew's own moves and race Linear's GitHub integration.

## Design

### 1. Status mapping, per project

Each project gets a "Ticket sync" section on its edit page (`ProjectForm`):

```
Ticket sync — HHA (Linear: Householder team)
  Phil starts building  ->  [ In Progress ▾ ]
  PR opened             ->  [ In Review   ▾ ]   (or: no status change)
  PR merged             ->  [ Done        ▾ ]   (or: no status change)
  When Phil's build fails:
    Ticket status  (•) Keep as is   ( ) Return to previous status
    [x] Add label "phil-failed"
    [x] Comment with the reason
```

- **Linear:** the dropdowns list the team's workflow states (queried from the team). Phil pre-fills the mapping by state type and name: the first `started` state for "starts building"; a `started` state whose name contains "review" for "PR opened", else no status change; the first `completed` state for "PR merged". Andrew corrects it once.
- **GitHub issues:** statuses are only open/closed. "Starts building" and "PR opened" have no status (labels only); "PR merged" can close the issue (default: close).
- **No mapped status ⇒ label + comment.** When a step has no status, Phil adds a label (`phil-building`, `phil-pr`) and still comments. Labels Phil adds for a step are removed when the next step applies.
- Saved per project; a project with no saved mapping uses the pre-filled defaults.

Linear's GitHub integration may also move a ticket on PR events. When both point to the same state, the result is the same; Phil only writes a status if the ticket isn't already in it, so the two don't flip-flop.

### 2. Events Phil writes to the ticket

| Factory event | Ticket status | Label | Comment |
|---|---|---|---|
| Build starts (run first goes `running`) | mapping "starts building"; remember the ticket's previous status on the item | `phil-building` if no status | "Started building." (exists) |
| Needs you (question, run budget, factory budget) | unchanged | — | once per pause: what Phil is waiting for, link to the factory |
| PR opened | mapping "PR opened" | `phil-pr` if no status | "PR opened: <url>" (exists) |
| PR merged | mapping "PR merged" | remove Phil's step labels | "PR merged: <url>" |
| PR closed without merge | unchanged | `phil-failed` | "PR closed without merging: <url>. Needs a decision in the factory." The item shows as needing you. |
| Build fails on its own | per the failure setting (default unchanged) | `phil-failed` if enabled | reason + factory link if enabled |
| Retry (from the factory) | mapping "starts building" when the new run starts | removes `phil-failed` | "Retrying." |
| Stop work (from the factory) | the status Andrew chose | removes Phil's labels | Andrew's reason |

No status change happens during triage and readiness checking; those already comment when they need answers.

### 3. Stop work dialog

The Stop button on an item (today `POST /api/items/:id/stop`) opens a form:

```
┌ Stop work on HHA-142 ─────────────────────┐
│ Reason                                     │
│ [ Taking this over in my own session     ] │
│ Ticket status   [ In Progress ▾ ]          │
│ [ ] Keep it in Phil's queue                │
│                     [Cancel]  [Stop work]  │
└────────────────────────────────────────────┘
```

- The status list is the ticket's team states (Linear) or open/closed (GitHub). Default: the status the ticket had before Phil started building (falls back to the current status).
- Reason is required; it becomes the ticket comment.
- Unless "Keep it in Phil's queue" is ticked, Phil removes the `phil` label so it doesn't pick the ticket up again, and the item leaves the queue (`stopped`/`dropped` as today). Ticked: the item stays and can be retried.
- Typical uses: deprioritised (Backlog/Todo), dropped (Cancelled), taken over by hand (In Progress, label removed).

### 4. Changes on the ticket while Phil works

| On the ticket | Phil |
|---|---|
| Moved to Done/Cancelled (completed/canceled state) or GitHub closed | stops and drops (as today) and comments that it stopped because the ticket was closed |
| Deleted (Linear `Issue` remove) | same as cancelled; no comment possible |
| `phil` label removed | stops and drops (as today) and comments |
| Description edited | as today (wakes triage / nudges the build); no comment |
| Moved to any other status not set by Phil (e.g. back to Todo/Backlog) while building or `pr_open` | treated as **Stop work** keeping the status: stops the build, comments "Stopped because the ticket was moved to <status>. Retry in the factory to restart." Retry restarts the work. |

Phil ignores status changes it made itself (it compares against the status it last wrote) and changes that arrive while the ticket is already in a mapped status for the current step.

**Moves while the item is `pr_open`** (Linear's GitHub integration moves tickets on PR events, so most of these are not Andrew stopping work) *(designer's call)*:
- To a `started` state (e.g. the integration's In Review, or a review state other than the mapped one): ignored; not a stop.
- To a `completed` state: Phil asks GitHub for the item's PR first. Merged ⇒ the merge handler (section 6), not a stop. Not merged ⇒ treated as closed (stop and drop with comment).
- To a `canceled` state: stop and drop, as for any cancel.
- To a `backlog`/`unstarted` state: Stop work keeping that status, as above.

**Which items these rules cover** *(designer's call)*: the Stop dialog and the ticket-move rules apply to every item Phil is still working on: `triaging`, `checking`, `waiting`, `ready`, `building` (including runs paused on a question or budget) and `pr_open`. Stopping an item with no live run skips the "stop the build" part; everything else (reason comment, chosen status, label removal, queue removal) is the same. Linear requires a new webhook case for state moves to non-closed states; Linear `Issue` remove is added. The GitHub App adds the `pull_request` event subscription.

### 5. Delivery queue (approach B)

- New D1 table `ticket_updates`: id, project_id, item_id, ticket external id, sequence, kind (status/add_label/remove_label/comment), payload, idempotency key, status (pending/delivered/failed), attempts, next_attempt_at, last_error, created_at, delivered_at.
- Every factory event in section 2 records its updates in the same step that changes the factory state (so a crash can't lose them). Updates for one ticket are delivered strictly in order; different tickets don't block each other.
- The delivering job runs on the ProjectAgent's alarm. It retries with backoff (for example 1 min, 5, 15, 60, then hourly up to 24 h), then marks the update failed.
- **Never overwrite someone else's move (compare-and-set)** *(designer's call)*: before a status write, Phil reads the ticket. Already in the target ⇒ done. Still in the status Phil expects (`last_written_status`, or `ticket_status_before` for the first write) ⇒ write. Anywhere else ⇒ Phil does not write the status; it comments "Didn't move this ticket to <target> because it was moved to <current>", and the update counts as delivered (in sync), since the ticket reflects a human or integration decision. The exception is "PR merged": the merge is a fact, so Phil moves the ticket to the mapped status unless it is already `completed`.
- **Failed updates don't freeze a ticket** *(designer's call)*: an error that can never succeed (4xx other than 408/429: invalid state, ticket gone, permission denied) fails the update at once; 408, 429, 5xx and network errors retry with backoff. A failed update is set aside: later updates for the ticket continue in order (a later status supersedes it anyway). The item shows "sync failed", one `ticket_sync_failed` email goes out, and "Retry sync" re-sends only the failed updates.
- **No duplicates:** labels are add/remove (idempotent); comments carry a hidden marker with the idempotency key, and Phil checks recent comments for that marker before posting after a retry.
- A newer status update for the same ticket replaces an undelivered older one (only the latest desired status matters); comments are never collapsed.
- **Visible:** each item shows its sync state (in sync / retrying / failed) on the queue and item pages. An update that fails after retries sends one email (`ticket_sync_failed`) through the existing notifier, deduplicated per item. Andrew can press "Retry sync" on the item.

### 6. PR safety check

Every 15 minutes, per project, Phil asks GitHub for the state of each open PR Phil made, whatever the item's state: `pr_open`, but also items that were stopped or dropped while their PR stayed open (Phil never closes PRs). A merge or close that the webhook missed is handled exactly as if the webhook had arrived. Webhook and check share one handler that is idempotent per PR (the PR's final state is recorded once).

**A PR merged or closed after its item was stopped or dropped** *(designer's call)*: the merge still happened, so Phil records it. On merge: comment "PR merged: <url>" and move the ticket to the mapped merged status unless it is already `completed` (the merge is a fact; Andrew's earlier "Backlog" choice no longer reflects reality). On close without merge: comment only; the item stays stopped/dropped.

### 7. Item and run data

- The item gains: `ticket_status_before` (the status before Phil started), `last_written_status`, and a derived sync state.
- `pr_open` items move to a new `merged` state on merge (or reuse a terminal state; builder's call) and to needs-you on close without merge.

## Constraints

- Builds never wait on Linear or GitHub: ticket writes only go through the queue.
- Webhook handling stays as today (signature check, project routing, `ProjectAgent` serial chain).
- Respect API limits: Linear's rate limits and GitHub App limits; the delivery job backs off on 429/5xx.
- The GitHub App and Linear webhook setup changes (add `pull_request`, Issue remove) are documented in `factory/infra/README.md`; infrastructure stays declared in the repo where Terraform can hold it.
- Phil never merges and never closes a PR.

## Left to the builder

- Exact label names and colours; creating the labels on first use.
- The Linear query for team workflow states and caching it per project.
- How the hidden comment marker is encoded per source.
- Whether `merged` is a new item state or recorded on the run.
- Backoff numbers within the stated shape.
