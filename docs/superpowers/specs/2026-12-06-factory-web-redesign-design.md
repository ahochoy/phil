# Factory web app redesign

Rebuild the factory's web app (`factory/web`) to the new design in the UI handoff, wired only to what the factory does today.

## Why

The factory works end to end, but its web app is a plain Mantine admin screen. The user commissioned a full design (the "Phil UI handoff") for how the factory should look and feel: a calm, dark, Bauhaus-style operating surface centred on chatting with Phil and watching agents work on a board. The user wants the UI in place before the full end-to-end test on a real ticket, so the test is run through the interface people will actually use. Feature work (eval mode, chat and voice, batches and parallel builds, web app tuning) comes after the test.

## The source material

The handoff lives outside the repo at `~/Downloads/Phil-UI-Handoff/`:

- `HANDOFF.md`: the spec (product model, tokens, motion, screens, behaviours checklist). It is the reference for everything this document doesn't override.
- `screens/*.png`: one render per screen and state, at 1440 px.
- `source/*.dc.html`: exact values for spacing, colour and copy. They use a design-canvas templating syntax (explained in HANDOFF.md §7). Read them for values; don't port the markup.
- `assets/`: `phil-avatar.png`, the eight project icon SVGs (`currentColor`), `plus-tile.svg` (unused).

**First step of the build:** copy `HANDOFF.md`, `screens/` and `assets/` into the repo at `docs/design/factory-ui/` so the reference is versioned with the code, and copy the avatar and icons into the web app's own assets. The `source/` files are copied too (they're small), for exact values.

## Goals

- Every designed screen rebuilt in the new look: Home, Project board, Agent detail (the sidebar), Projects list, Add project, Settings, and the header with its spend popover.
- Everything the current app can do stays reachable. Nothing is lost in the move (see "Keep every existing capability").
- Works on desktop (designed at 1440 px) and on mobile: side columns stack, toolbars wrap, wide tables scroll sideways.
- Accessible: real buttons and links, `aria-label` on icon-only buttons, `aria-pressed`/`aria-expanded` on toggles, text contrast 4.5:1 or more, and `prefers-reduced-motion` honoured.

## Non-goals

- **No design element without a backend.** The user's ruling: pieces of the design that nothing in the factory backs today are left out, not shown disabled and not filled with placeholder numbers. They arrive with their features later. The list is under "Left out".
- No new factory behaviour (no queue control, no concurrency, no new agent runtimes), except the few small fields listed under "Backend changes".
- No light theme. The design is dark only.

## Anti-goals

- Fake data on screen. A number in the UI must come from the factory. If a tile has no source, it isn't drawn.
- Losing a capability the current screens have (stopping work with the ticket-status choice, answering a budget question, retrying ticket sync, past runs, model calls, triage events).
- Breaking links that already exist outside the app: emails and ticket comments link to `https://factory.philagent.dev/items/<id>` (`worker/src/notify/notifier.ts`, `itemUrl`). Those URLs must keep working.

## Approaches considered

1. **Keep Mantine for the hard widgets, own CSS for the look. (Chosen.)** The design tokens become CSS variables and a dark Mantine theme. Mantine stays where it saves real accessibility work: Modal (focus trap, Esc), Popover (outside click, Esc, positioning), Select/NativeSelect, and text inputs. Everything visual is our own small components with CSS modules. Two styling systems coexist, but the hardest accessibility comes for free and the existing tests (which find elements by role and text) keep working.
2. **Drop Mantine; plain CSS and our own components.** Cleanest match and a smaller bundle, but we'd rebuild focus trapping, popovers and accessible selects ourselves: more code and more accessibility risk with no visible gain.
3. **Mantine everywhere, restyled through its theme.** Least new code, but the design is custom enough (shape legends, collapsible column strips, the dot wave, a sidebar that pushes the chat) that we'd fight Mantine's markup and override half its styles. The most brittle.

The user picked 1.

## Decisions made with the user

- Leave out anything with no backend (above).
- **Home chat shows tabs for active project channels only.** There is no `# general` channel: chat is per project today (one ProjectAgent Durable Object each). The factory-wide channel comes with the chat and voice work. Home opens on the project that most needs the user (a project with a Needs you item), otherwise the project with the most recent activity.
- Build approach 1, one screen at a time (see "Order of work").

## How the design maps onto the factory today

### Board columns and item states

Items (`QueueItem` in `web/src/api.ts`) map to the six columns like this:

| Column | Shape | Items |
|---|---|---|
| Incoming | ▶ gray | `triaging`, `checking`; `ready` with `buildQueuedAt` null (passed the check, not yet started) |
| Next up | ○ blue | `ready` with `buildQueuedAt` set, oldest `buildQueuedAt` first |
| In progress | ● blue | `building` whose run doesn't need the user |
| Needs you | ▲ red | `waiting`; any item whose `run.needsYou` is true; any item with `needsAttention` set (`check_failed`, `parked`, `pr_closed`); `failed` |
| In review | ▼ yellow | `pr_open` |
| Done | ■ gray | `merged`, within the chosen Done window |

**Active project** means not archived. Paused projects count as active: they keep their chat tab, Home card and search result, with a "Paused" chip. (My call: a paused project still has work and a chat worth seeing.)

**Merge time** comes from a new `items.merged_at` (see "Backend changes"), used by the Done window, Home's RECENTLY column and History. `updatedAt` moves after a merge (ticket sync) and a run's `endedAt` doesn't mark the merge, so neither is reliable. (Builder-check finding; my call.)

**Live lines** (the latest feed line on In progress cards and in Home's NOW column) come from polling `GET /api/items/:id?after=<last id>` for each building item. The factory builds one item per project at a time, so that is about one extra request per project per poll. (My call; no new endpoint.)

`stopped` and `dropped` items appear only in History. An item appears in exactly one column; Needs you wins over the others when its rule matches.

- **The Queue button is backed.** Triage moves an item to `ready` without queueing it (`graphs/triage.ts`); the user starts it with the `start` verb, which today is the item page's **Start build** button. On the board that is the design's **Queue** button on Incoming cards, shown only on `ready` items with `buildQueuedAt` null. The sidebar footer offers the same action as **Start build**. (Builder-check finding; my call.)
- **Next up** is otherwise read-only: no drag handles, no "Ask Phil to plan the next 5". The note above the list reads "In this order · 1 at a time", because the worker builds one item per project at a time (`worker/src/builds.ts`). Item #1 is labelled "Starts next". Estimates (`~25 min`) are left out: nothing produces them.
- **In progress cards** show the ticket key, a running timer from `run.startedAt`, the title, the agent badge (always `π Pi`, the only runtime), and the latest feed line as the live status. First click opens the small expansion (the last 3 to 4 feed lines from `GET /api/items/:id`, plus **Open feed**). Open feed opens the agent sidebar.
- **Needs you cards** show the question (`run.question`, or the readiness `openQuestions`, or a plain sentence for `needsAttention` and `failed`) and the actions the factory supports for that case: **Answer** (opens the sidebar on the answer box) only when a run is waiting on the user, since the `answer` verb reaches a run's agent; for a `waiting` item (readiness questions, no run) **Answer on the ticket** (opens `externalUrl`, where the user replies and Phil re-checks) instead; **Retry** for failed builds; **Reply in chat** (opens the project chat). (Builder-check finding; my call.) The mock's quick-answer buttons (Resend / Loops) are left out: questions are free text with no options.
- **In review cards** show the PR link. The "checks passed" text is left out unless the run already carries check status (it doesn't today).
- **Done rows** show the title and PR number; "See all in History" links to History filtered to the project.
- Column collapse and the toolbar toggles share one state, saved per project in `localStorage`. The Done window (24 hours, 3 days, 7 days, 30 days; default 3 days) is saved in `localStorage` too.
- Items with `syncState` of `retrying` or `failed`, and items held by the factory budget (`budgetReason`), show a small note on their card, as the current queue does.

### Agent sidebar (the large expansion)

Opened from Open feed, from any card in the stacked-lane board, and from the `/items/:id` URL.

- **Layout:** board as stacked lanes | project chat (360 px) | sidebar (about 500 px), with the sidebar pushing the chat. On narrow screens the sidebar takes the full width and the other panes hide behind it.
- **Header:** status shape, ticket key, links to the ticket (`externalUrl`) and the branch (when `run.branch` is set), close button.
- **Tiles:** AGENT (`Pi`), RUNNING (timer, or total duration once ended), COST (`run.spentUsd` against `run.budgetUsd`). CHANGES is left out (no diff stats).
- **Plan bar:** five steps, which map one to one onto `RunStage`: setup, plan, build, review, pr. Done steps blue; the current step pulses; times from `stageTimes`.
- **Activity feed:** `feed` lines (`RunEvent`), polled with `after=<last id>` as `ItemDetail` does today. Icons by `kind`: `phil` φ, `agent` ◇, `error` ▲ red, `user` your bubble style, `ticket` a ticket mark. Feed lines are text only; there are no diff or terminal blocks, so those styles are not built. The newest line is labelled "now" while the run is active.
- **Footer actions** (each only when the factory allows it for the current state, using the existing verbs): **Start build** for a `ready` item not yet queued; **Answer** box when the run needs the user (including the budget question, with the existing budget answer flow); **Nudge** (send a note to the agent); **Retry**; **Retry sync** when ticket updates failed; **Stop**, which opens the existing Stop dialog (reason, ticket status, keep in queue). Pause is left out: there's no pause verb. Files (n) is left out.
- **Details section** at the bottom, collapsed by default, holding everything else the current item page shows: triage path and reasons, open questions, item events, model calls (with cost and tokens), past runs, failed ticket updates. These are restyled, not dropped.

### Home

- **Left: chat.** Tabs for each active project channel, with a red ▲ when that project has a Needs you item. The panel reuses the existing `ChatPanel` behaviour (WebSocket per project via `chatSocketUrl`), restyled: Phil's messages with the avatar and no bubble, the user's messages in right-aligned bubbles, the composer as a large input. The yellow voice button is left out. The dot-wave status line shows while Phil is replying (the existing "thinking" state). "N agents online" becomes the count of building items across active projects, or is left out if that reads oddly; builder's call.
- **Right: active project cards.** Icon (coloured by attention), name, status chip (Needs you / N to review / On track), the segmented progress bar by column (including Next up, which the mock missed), legend counts, a **NOW** column (live lines for building items and the Needs you item) and a **RECENTLY** column (the 2 to 3 most recently merged items with relative times). Data comes from `listItems` per active project; there are only a handful of projects, so no new summary endpoint.

### Header and shell

- Logo (yellow φ plus "phil"), nav: Home, Projects, History; breadcrumbs on project screens (`Projects / ◆ Householder`).
- Right side: the **spend pill** (bars icon, current month's spend) opening the menu-bar popover with the **Spend tab only**: month total against the monthly limit, the threshold marker at the first configured threshold, spend by project with icons, and the week's figure. Daily spend bars, projected end, tokens/compute tiles and cost per merged PR are left out unless `/api/spend` already provides them (it provides totals, per-project and per-step/model breakdowns, not daily series). The step/model breakdown may appear as a compact list. Click outside or Esc closes it.
- **Search** over active projects, filtering in the browser and navigating to the chosen project's board. The archive search lives on Projects → Archived.
- Settings gear links to Settings.
- The background dot grid and its drift run on every full screen (CSS from any `source/*.dc.html`, `.bgx` and `@keyframes drift`).
- The existing budget banner stays, restyled to the design (red or yellow strip under the header).

### Projects list

The table as designed: icon, name and description, repo and ticket source, board bar with counts, building count ("active agents"), last activity (latest `updatedAt` across the project's items), month spend (from `/api/spend` byProject), status chip. Active | Archived tabs; Archived rows are dimmed and searchable. A paused project shows a "Paused" chip.

### Add project and project Settings

- **Add project modal** (Mantine Modal): Name; Repository (a text field, `owner/name`, as today: listing the GitHub App's repositories isn't available and is left out); Description ("only you see this"); Icon (eight blobs); Ticket source cards for **Linear and GitHub Issues only** (Trello, Monday.com, Jira left out), each showing today's source fields (team / parent ref and the label) without a Connected/Not connected note, since the factory can't tell; Instructions for Phil (the existing `contextMd`); Docs and links (name and URL rows). Right column: the live preview card and the "When you create it" list, reworded to what actually happens. Create calls the existing `createProject`.
- **Project Settings** (the project sub-nav's Settings tab): everything the current ProjectForm edits that the modal doesn't (spec and policy text, ticket sync status mapping, per-step models, action mode, build budget, registries, paused/active), plus icon, description, links and **Archive** (with an Unarchive on archived projects). Restyled in the design's card-and-row style.
- **Docs and links** tab on the project: the list of links, editable.

### Settings

The left settings nav with **Budget** and **Notifications** only (the two pages that exist), restyled to the Settings screen's card-and-row style. Integrations, Agents, General and Voice are left out.

### History

Not designed in the mocks; built in the same visual system. A factory-wide list of ended items (`merged`, `stopped`, `dropped`, `failed`, and `merged` items older than the Done window), newest first, filterable by project and by outcome, each row linking to the item's sidebar. Data from `listItems` per project, filtered in the browser.

### Motion

As HANDOFF.md §3: dot grid drift, dot sine wave (thinking, loading, progress), blinking live dot on in-progress lines, entrances for popover/sidebar/new lines, the bobbing avatar on the floating chat button, all switched off under `prefers-reduced-motion` (static states kept). The yellow "speaking" wave is left out with voice.

### Floating chat button

On the board and other project screens: the bobbing avatar, `# <project>`, and "N questions waiting" with a red ▲ when the project has Needs you items. It opens the project chat as a side panel.

## Left out (no backend yet)

Each comes back with the feature named:

- `# general` channel → chat and voice.
- Voice button, Loud mode, spoken summaries, the speaking wave → chat and voice.
- CPU pill and the System tab (CPU, memory, latency, queue, sandboxes, services) → a future monitoring feature.
- Queue control: drag to reorder, Queue from Incoming, plan the next 5, concurrency setting, estimates → batches and parallel builds.
- Agent types other than Pi (Claude Code, Phil agent) and the runtime settings → web app tuning.
- CHANGES tile, diff and terminal blocks, Files (n), Pause → no data or verb yet.
- Integrations page, connection status, repo picker from GitHub, Trello/Monday.com/Jira → integrations work.
- Quick-answer buttons on questions and inline chat actions → needs structured questions.
- Daily spend bars, projected end, cost per merged PR → needs a daily spend series.
- PR check status on In review cards → needs check data.

## Backend changes (small, part of this work)

One migration (`0010`) and the matching API fields:

- `projects.icon` (one of `pebble`, `bean`, `drop`, `clover`, `cloud`, `kidney`, `star`, `wave`; default `pebble`).
- `projects.description` (text, default empty).
- `projects.links` (JSON list of `{name, url}`, default empty; URLs must be `http(s)`).
- `projects.archived_at` (nullable timestamp). An archived project's channel disappears from Home, it's excluded from active search and Home cards, and the factory treats it like a paused project for new work (webhooks and mentions don't start anything). Archiving a project that has items in working states (`WORKING_STATES`) is refused with a message saying which items to stop first.

- `items.merged_at` (nullable timestamp), set where ticket sync records a merge (`ticket-sync/pr.ts`, the `state = 'merged'` update). Existing merged items are backfilled from `updated_at`. Returned on `Item` as `mergedAt`.

`GET /api/projects` returns the new project fields; `POST` and `PATCH` accept them with validation. No other backend change.

## Keep every existing capability

Routes after the change:

| Route | Screen |
|---|---|
| `/` | Home |
| `/projects` | Projects list (`?archived=1` for the Archived tab) |
| `/projects/new` | Projects list with the Add project modal open |
| `/projects/:id` | Board |
| `/projects/:id/items/:itemId` | Board with the agent sidebar open on that item |
| `/projects/:id/history`, `/projects/:id/links`, `/projects/:id/settings` | Project sub-nav tabs |
| `/history` | History |
| `/settings/budget`, `/settings/notifications` | Settings |
| `/items/:id` | Loads the item and redirects to `/projects/<its project>/items/:id` (keeps email and ticket links working) |
| `/projects/:id/edit` | Redirects to `/projects/:id/settings` |

Every action reachable today must be reachable after: create/edit project, pause/resume, ticket sync mapping, start, stop (with the dialog), answer, budget answer, nudge, retry, retry sync, chat, budget settings, notification settings and test email, the notifications log, spend.

## Constraints

- Stack stays: React 19, react-router 8, Vite, Vitest + Testing Library, Mantine 9 (narrowed to the widgets above). Styling by CSS modules plus one global tokens file.
- Fonts: Inter and JetBrains Mono, self-hosted through npm packages (no external font CDN; the app sits behind Cloudflare Access). Use current versions (the project keeps dependencies current).
- The colour, type, spacing and radius tokens are HANDOFF.md §2, verbatim. `--text-5` is never used for text.
- Polling stays as today (`usePolling`); no new realtime channel.
- Tests: existing tests keep passing where the behaviour remains (update selectors only where markup legitimately changed); new components and the state-to-column mapping get tests. `npm test` and `npm run typecheck` green in `factory/web` and `factory/worker`.
- Deploy only when the user asks; the migration is applied to remote D1 just before the deploy.

## Order of work

1. Copy the handoff into `docs/design/factory-ui/`; tokens, fonts, dark theme, the shell (header, nav, dot grid), shared components (StatusShape, ProjectIcon, DotWave, chips, buttons).
2. Backend: migration 0010 and the project fields.
3. Board, including the state-to-column mapping, collapse, Done window, cards and the small expansion.
4. Agent sidebar and the `/items/:id` redirect; retire the old ItemDetail page once its capabilities live in the sidebar.
5. Home (chat tabs and project cards), with the floating chat button on project screens.
6. Projects list, Add project modal, project Settings, Docs and links.
7. Settings (Budget, Notifications) and History.
8. Spend popover, search, budget banner, mobile pass, reduced-motion and accessibility pass.

Each step leaves the app working and its tests green.

## Left to the builder

- Component boundaries and file layout inside `web/src`.
- Exact copy for empty states, error states and sentences the mocks don't cover, in the design's voice.
- The polling interval for Home cards and the board (reuse today's values).
- Whether "N agents online" is shown (as the building count) or left out.
- How the Details section in the sidebar is grouped.
