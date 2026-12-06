# Factory web app redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild `factory/web` to the Phil UI handoff's design, wired only to what the factory backs today, plus the small backend fields the design needs.

**Architecture:** Design tokens become CSS variables in one global file and a dark Mantine theme. Mantine stays for Modal, Popover, Select/NativeSelect and text inputs; everything visual is our own components with CSS modules. Board placement is one pure function (`boardColumn`) that every screen shares. The old item page's data loading moves into a hook that the new agent sidebar renders.

**Tech Stack:** React 19, react-router 8, Mantine 9, Vite 8, Vitest 5 + Testing Library (web); Cloudflare Workers + D1 + zod (worker); `@fontsource-variable/inter` and `@fontsource-variable/jetbrains-mono` 5.3.1.

**Spec:** `docs/superpowers/specs/2026-12-06-factory-web-redesign-design.md`. The design reference is `HANDOFF.md`, `screens/*.png` and `source/*.dc.html` (copied into `docs/design/factory-ui/` in Task 1). Executors read the spec and the relevant HANDOFF section for every screen task.

## Global Constraints

- Leave out every design element with no backend (spec "Left out"). Never draw placeholder numbers or disabled "coming soon" controls.
- Tokens are HANDOFF.md §2 verbatim. `--text-5` is never used for text; `--text-4` is the lowest contrast allowed for text.
- Status shapes and colours exactly as HANDOFF.md §1 "Board states". The shape carries the meaning; colour never carries it alone.
- Dark theme only (`forceColorScheme="dark"`).
- Fonts self-hosted from npm, no font CDN.
- Mantine only for Modal, Popover, Select/NativeSelect, TextInput/Textarea/NumberInput/Checkbox/Radio. No Mantine layout or typography components (`Group`, `Stack`, `Text`, `Title`, `AppShell`, `Container`, `Card`, `Paper`, `Badge`, `Alert`, `Table`) in new or rewritten code.
- Every capability listed in the spec's "Keep every existing capability" stays reachable.
- `/items/:id` URLs (emails, ticket comments) keep working.
- `prefers-reduced-motion: reduce` turns off drift, wave, blink and bob loops; static states stay.
- Accessibility: real buttons and links, `aria-label` on icon-only buttons, `aria-pressed` on toggles, `aria-expanded` on collapsibles.
- Repo files are edited only with Edit/Write (no sed, scripts or heredocs). Commits: write `.git/phil-commit-msg.txt` with Write (Read it first), then run `git commit -F .git/phil-commit-msg.txt` as a separate command. Messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Stage only the task's files.
- Work on branch `factory-web-redesign`. No deploy and no remote D1 migration.
- Tests: `cd factory/web && npm test && npm run typecheck`; `cd factory/worker && npm test && npx tsc --noEmit`. Both green at the end of every task.

## Review Focus

1. An item that matches more than one column (a `failed` item with `needsAttention`, a `building` item whose run needs the user, a `pr_open` item whose run needs the user) must land in exactly one column, Needs you winning. Task 3.
2. A `merged` item with `mergedAt` null (a row the backfill missed) must still place in Done using `updatedAt`, not vanish. Task 3.
3. A stale or hand-edited `localStorage` value (unknown column name, junk JSON, an unknown Done window) must fall back to the defaults, not crash the board. Task 5.
4. An old `/items/<id>` link to an item that no longer exists must show a plain "not found" page with a link home, not loop or go blank. Task 4.
5. A factory with no active projects (all archived, or none yet) must show Home's empty state with Add project and no chat tabs, not crash. Task 8.

---

### Task 1: Foundation: reference copy, tokens, fonts, theme, shared visual components

**Files:**
- Create: `docs/design/factory-ui/` (copy `HANDOFF.md`, `screens/`, `source/`, `assets/` from `~/Downloads/Phil-UI-Handoff/`; copying binary files with `cp` is fine, they aren't edited)
- Create: `factory/web/src/assets/phil-avatar.png`, `factory/web/src/assets/project-icons/*.svg` (copies)
- Create: `factory/web/src/styles/tokens.css`, `factory/web/src/styles/global.css`, `factory/web/src/theme.ts`
- Create: `factory/web/src/ui/StatusShape.tsx`, `ui/ProjectIcon.tsx`, `ui/DotWave.tsx`, `ui/Chip.tsx`, `ui/Button.tsx`, `ui/DotGrid.tsx`, each with a `.module.css`
- Modify: `factory/web/src/main.tsx`, `factory/web/package.json`, `factory/web/src/test/utils.tsx` (render with the same theme)
- Test: `factory/web/src/ui/ui.test.tsx`

**Interfaces:**
- Produces:
  - `type Column = "incoming" | "next" | "progress" | "needs" | "review" | "done"` and `COLUMNS: Column[]` (in this order) and `COLUMN_LABEL: Record<Column, string>` ("Incoming", "Next up", "In progress", "Needs you", "In review", "Done") in `src/ui/columns.ts`.
  - `StatusShape({ column, size?, live? }: { column: Column; size?: number; live?: boolean })`: an inline SVG with `role="img"` and `aria-label={COLUMN_LABEL[column]}`; `live` adds the 1.6 s blink.
  - `type IconName = "pebble" | "bean" | "drop" | "clover" | "cloud" | "kidney" | "star" | "wave"`, `ICON_NAMES: IconName[]`.
  - `ProjectIcon({ name, tone, size? }: { name: IconName; tone: "default" | "needs" | "review" | "archived"; size?: number })`: colour `--text-1` / `--red` / `--yellow` / `--done`; `aria-hidden`.
  - `DotWave({ variant, percent? }: { variant: "thinking" | "loading" | "progress"; percent?: number })`: `aria-hidden`; dot counts and timing from HANDOFF.md §3.
  - `Chip({ tone, children })` with tone `"needs" | "review" | "outline" | "neutral"`; `Button({ variant: "primary" | "outline" | "danger" | "ghost", ...buttonProps })`.
  - `DotGrid()`: the `.bgx` background layer from any `source/*.dc.html`.
- Consumes: nothing.

- [ ] **Step 1:** Create branch `factory-web-redesign` from `main`. Copy the handoff into `docs/design/factory-ui/` and the avatar and eight icons into `factory/web/src/assets/`.
- [ ] **Step 2:** `npm install @fontsource-variable/inter@5.3.1 @fontsource-variable/jetbrains-mono@5.3.1` in `factory/web`.
- [ ] **Step 3: Write the failing tests** in `src/ui/ui.test.tsx`:

```tsx
test("each column's shape is labelled with the column name", () => {
  for (const column of COLUMNS) {
    render(<StatusShape column={column} />);
    expect(screen.getByRole("img", { name: COLUMN_LABEL[column] })).toBeInTheDocument();
    cleanup();
  }
});
test("project icon colour follows its tone", () => {
  const { container } = render(<ProjectIcon name="pebble" tone="needs" />);
  expect(container.firstElementChild).toHaveStyle({ color: "var(--red)" });
});
test("the dot wave is hidden from assistive tech", () => {
  const { container } = render(<DotWave variant="thinking" />);
  expect(container.firstElementChild).toHaveAttribute("aria-hidden", "true");
});
test("progress wave lights dots up to the percentage", () => {
  const { container } = render(<DotWave variant="progress" percent={50} />);
  const dots = container.querySelectorAll("[data-dot]");
  const lit = container.querySelectorAll("[data-dot='lit']");
  expect(lit.length).toBe(Math.round(dots.length / 2));
});
```

- [ ] **Step 4:** Run `npm test -- src/ui` in `factory/web`. Expected: FAIL (modules not found).
- [ ] **Step 5:** Implement. `tokens.css` holds HANDOFF.md §2 colours as listed plus radius and font variables; `global.css` sets body background `--bg`, Inter/JetBrains Mono, and the `prefers-reduced-motion` rule that sets `animation: none` on everything carrying the `data-motion` attribute. `theme.ts` exports a Mantine theme mapping fonts, radius and the dark palette to the tokens. `main.tsx` imports the fonts, Mantine styles, `tokens.css`, `global.css`, and renders `<MantineProvider theme={theme} forceColorScheme="dark">`. Project icon SVGs are imported as URLs and drawn with a CSS mask filled with `currentColor` (so tone colours them).
- [ ] **Step 6:** Run `npm test && npm run typecheck` in `factory/web`. Expected: PASS (existing tests included).
- [ ] **Step 7:** Commit: "Factory web: design tokens, fonts and shared visual components".

### Task 2: Backend: project icon, description, links, archive; item merge time

**Files:**
- Create: `factory/worker/migrations/0010_ui_fields.sql`
- Modify: `factory/worker/src/db/repo.ts` (`Project`, `ProjectRow`, `projectFromRow`, `createProject`, `updateProject`, `Item`, `ItemRow`, `itemFromRow`), `factory/worker/src/api.ts` (schemas, `patchProject`), `factory/worker/src/ticket-sync/pr.ts` (the `state = 'merged'` update)
- Test: `factory/worker/test/migrations.test.ts`, `factory/worker/test/api.test.ts`, `factory/worker/test/ticket-sync/` (the existing PR-merge test file)

**Interfaces:**
- Produces (worker `Project`, and the same on web `Project` in Task 3): `icon: IconName` (default `"pebble"`), `description: string` (default `""`), `links: { name: string; url: string }[]` (default `[]`), `archivedAt: number | null`. Worker `Item` and web `Item`: `mergedAt: number | null`.
- `PATCH /api/projects/:id` accepts `icon`, `description`, `links`, and `archived: boolean`. `POST` accepts `icon`, `description`, `links`.

- [ ] **Step 1: Write the failing tests.**
  - `migrations.test.ts`: `test("0010 adds the project UI fields and backfills merged_at")`: insert a project and a `merged` item (with `updated_at = 1234`) before 0010, run 0010, then assert the project has `icon = 'pebble'`, `description = ''`, `links_json = '[]'`, `archived_at IS NULL`, and the item's `merged_at = 1234`; a non-merged item's `merged_at` is NULL.
  - `api.test.ts`:
    - `"POST /api/projects saves icon, description and links"`: returns them, defaults applied when omitted.
    - `"links must be http(s)"`: `{ links: [{ name: "x", url: "javascript:alert(1)" }] }` gives 400.
    - `"icon must be one of the eight"`: `icon: "square"` gives 400.
    - `"archiving a project with work in progress is refused"`: a project with a `building` item, `PATCH { archived: true }`, gives 409 with an error naming the item's `externalKey`.
    - `"archiving pauses the project and sets archivedAt"`: no working items; after `PATCH { archived: true }` the project has `archivedAt` set and `status: "paused"`; `PATCH { archived: false }` clears `archivedAt` and leaves `status: "paused"`.
  - The PR-merge ticket-sync test: after a merge is recorded, the item has `mergedAt` equal to the time used in that update.
- [ ] **Step 2:** Run `npm test` in `factory/worker`. Expected: the new tests FAIL.
- [ ] **Step 3:** Write `0010_ui_fields.sql`: `ALTER TABLE projects ADD COLUMN icon TEXT NOT NULL DEFAULT 'pebble' CHECK (icon IN (...eight names...))`, `description TEXT NOT NULL DEFAULT ''`, `links_json TEXT NOT NULL DEFAULT '[]'`, `archived_at INTEGER`; `ALTER TABLE items ADD COLUMN merged_at INTEGER`; `UPDATE items SET merged_at = updated_at WHERE state = 'merged'`. A comment at the top says what it adds and why, in the style of 0009.
- [ ] **Step 4:** Implement the repo and API changes. Schemas: `icon: z.enum(ICON_NAMES)`, `description: z.string().max(2000)`, `links: z.array(z.strictObject({ name: z.string().trim().min(1).max(100), url: z.string().url().max(2000).refine(isHttpUrl) })).max(20)`, `archived: z.boolean()` (PATCH only). Archive in `patchProject`: when `archived: true`, refuse with 409 `"Stop these first: <keys>"` if any item is in a working state (`triaging`, `checking`, `waiting`, `ready`, `building`, `pr_open`); otherwise set `archived_at = now` and pause through `setPaused(id, true)` (the existing pausing path) when not already paused. `archived: false` clears `archived_at` only. The `merged` update in `ticket-sync/pr.ts` sets `merged_at` to the same timestamp as `updated_at`.
- [ ] **Step 5:** Run `npm test && npx tsc --noEmit` in `factory/worker`. Expected: PASS.
- [ ] **Step 6:** Commit: "Factory: project icon, description, links and archive; item merge time".

### Task 3: Web data layer: new fields and the board model

**Files:**
- Modify: `factory/web/src/api.ts` (types from Task 2; `api.updateProject` already passes a patch, add `archiveProject(id, archived: boolean)`), `factory/web/src/test/utils.tsx` (fixtures get the new fields)
- Create: `factory/web/src/board/model.ts`
- Test: `factory/web/src/board/model.test.ts`

**Interfaces:**
- Consumes: `Column` from Task 1; `QueueItem`, `Project` from `api.ts`.
- Produces, in `board/model.ts`:
  - `boardColumn(item: QueueItem): Column | null` (null for `stopped` and `dropped`).
  - `type DoneWindow = "24h" | "3d" | "7d" | "30d"`; `DONE_WINDOWS: { value: DoneWindow; label: string; ms: number }[]` with labels "Last 24 hours", "Last 3 days", "Last 7 days", "Last 30 days"; `DEFAULT_DONE_WINDOW: DoneWindow = "3d"`.
  - `mergedTime(item: Item): number` (`mergedAt ?? updatedAt`).
  - `placeItems(items: QueueItem[], window: DoneWindow, now: number): Record<Column, QueueItem[]>`: Next up sorted by `buildQueuedAt` ascending; Done only within the window, newest merge first; others by `updatedAt` descending.
  - `projectTone(items: QueueItem[], project: Project): "default" | "needs" | "review" | "archived"` (archived wins, then any Needs you, then any In review).
  - `projectChip(items: QueueItem[]): { tone: "needs" | "review" | "outline"; label: string }` ("Needs you", "N to review", "On track").
  - `isActiveProject(p: Project): boolean` (`archivedAt === null`).

- [ ] **Step 1: Write the failing tests** in `model.test.ts`, one per rule in the spec's column table. Name them after the rule, e.g. `"a ready item not yet queued is Incoming"`, `"a queued ready item is Next up"`, `"waiting is Needs you"`, `"a failed build is Needs you"`, `"pr_open is In review"`, `"stopped and dropped have no column"`. Plus the Review Focus cases:

```ts
test("Needs you wins over every other column", () => {
  expect(boardColumn(qi({ state: "failed", needsAttention: "pr_closed" }))).toBe("needs");
  expect(boardColumn(qi({ state: "building", run: summary({ needsYou: true }) }))).toBe("needs");
  expect(boardColumn(qi({ state: "pr_open", run: summary({ needsYou: true }) }))).toBe("needs");
});
test("a merged item with no merge time places by its last update", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  const placed = placeItems([qi({ state: "merged", mergedAt: null, updatedAt: now - 3_600_000 })], "24h", now);
  expect(placed.done).toHaveLength(1);
});
test("Done drops merges older than the window", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  const placed = placeItems([qi({ state: "merged", mergedAt: now - 4 * 86_400_000 })], "3d", now);
  expect(placed.done).toHaveLength(0);
});
test("Next up is oldest queued first", () => { /* two ready items with buildQueuedAt 2 and 1: order is 1, 2 */ });
test("projectChip counts reviews", () => { /* two pr_open items: { tone: "review", label: "2 to review" } */ });
```

- [ ] **Step 2:** Run `npm test -- src/board`. Expected: FAIL.
- [ ] **Step 3:** Implement `model.ts` and the `api.ts` changes.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: board model and the new project and item fields".

### Task 4: App shell, header and routes

**Files:**
- Create: `factory/web/src/shell/AppShell.tsx`, `shell/Header.tsx`, `shell/Logo.tsx`, `shell/Breadcrumbs.tsx`, with CSS modules; `factory/web/src/pages/ItemRedirect.tsx`, `pages/NotFound.tsx`
- Modify: `factory/web/src/App.tsx`
- Test: `factory/web/src/App.test.tsx`

**Interfaces:**
- Consumes: `DotGrid`, `Button` (Task 1).
- Produces:
  - `Header({ crumbs? }: { crumbs?: { label: string; to?: string; icon?: IconName }[] })`. Without `crumbs` it shows nav links Home (`/`), Projects (`/projects`), History (`/history`), with `aria-current="page"` on the active one. The right side has a `headerRight` slot (filled by Task 12's spend pill and search) and the settings gear link (`aria-label="Settings"`, to `/settings/budget`).
  - The route table from the spec's "Keep every existing capability", with page components stubbed where later tasks build them. Until those tasks land, a stub route renders the existing page (so nothing is lost mid-plan): `/` renders the existing `Projects` page until Task 8, `/projects/:id` the existing `ProjectPage` until Task 5, and so on.
  - `ItemRedirect`: loads `GET /api/items/:id` and navigates (replace) to `/projects/<projectId>/items/<id>`; on 404 renders `NotFound` with the text "That item doesn't exist." and a link to `/`.
  - `/projects/:id/edit` redirects to `/projects/:id/settings`.

- [ ] **Step 1: Write the failing tests** in `App.test.tsx` (render `<App />` in a `MemoryRouter` at the URL):
  - `"an old item link redirects to the item on its project's board"`: stub the item with `projectId: "p1"`; expect the location to become `/projects/p1/items/i1`. Expose the location with a test-only `<Route path="*" element={<LocationProbe/>}/>` or check a heading of the destination stub.
  - `"an old item link to a missing item says so"`: stub 404; expect the text "That item doesn't exist." and a link named "Home".
  - `"the edit URL redirects to project settings"`.
  - `"the header marks the current section"`: at `/projects`, the "Projects" link has `aria-current="page"`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement the shell (header 72 px tall, page padding 24px 36px, `DotGrid` behind every full screen) and the routes. Remove Mantine `AppShell`/`Container` from `App.tsx`.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: app shell, header and routes".

### Task 5: Project board

**Files:**
- Create: `factory/web/src/board/Board.tsx`, `board/Column.tsx`, `board/cards/IncomingCard.tsx`, `NextUpRow.tsx`, `ProgressCard.tsx`, `NeedsCard.tsx`, `ReviewCard.tsx`, `DoneRow.tsx`, `board/ColumnToolbar.tsx`, `board/useBoardPrefs.ts`, `board/useLiveLines.ts`, `pages/ProjectBoardPage.tsx`, `pages/ProjectLayout.tsx` (breadcrumbs, repo/source links, sub-nav Board / History / Docs and links / Settings), with CSS modules
- Modify: `factory/web/src/App.tsx` (`/projects/:id` and `/projects/:id/items/:itemId` use `ProjectLayout` + `ProjectBoardPage`)
- Delete: `factory/web/src/pages/Queue.tsx`, `pages/Queue.test.tsx`, `pages/ProjectPage.tsx` once the board covers them (port the Queue tests' assertions about budget notes, sync notes and stuck runs into the board tests)
- Test: `factory/web/src/board/Board.test.tsx`, `board/useBoardPrefs.test.ts`

**Interfaces:**
- Consumes: `placeItems`, `boardColumn`, `DONE_WINDOWS` (Task 3); `StatusShape`, `Chip`, `Button` (Task 1); `api.listItems`, `api.steer(id, "start")`, `api.getItem(id, after)`.
- Produces:
  - `useBoardPrefs(projectId: string): { hidden: Set<Column>; toggle(c: Column): void; window: DoneWindow; setWindow(w: DoneWindow): void }`, stored under `localStorage["phil.board." + projectId]` as `{ hidden: Column[]; window: DoneWindow }`. Unknown or invalid values fall back to `{ hidden: [], window: "3d" }`.
  - `useLiveLines(itemIds: string[]): Record<string, { text: string; at: number }[]>`: the last 4 feed lines for each id, polled with `after=<last id>` every 5 s while ids are given (uses `usePolling`).
  - `ProjectLayout` provides `{ project: Project; items: QueueItem[]; reload(): void }` to its children through `useProjectContext()`, polling `listItems` every 10 s (today's interval).
  - `Board({ items, project, selectedItemId?, onOpenItem(id) })`.

- [ ] **Step 1: Write the failing tests** in `Board.test.tsx`:
  - `"items land in their columns"`: one item per column; each column (region named by its label) contains its card.
  - `"Queue starts a ready item and it moves to Next up after reload"`: click "Queue" on the Incoming card; expect `POST /api/items/i1/start`.
  - `"Next up says one at a time and marks the first item Starts next"`.
  - `"an in-progress card shows the timer, Pi and the live line"`: a building item with `run.startedAt`; stub its feed; expect "Pi", a timer text, and the latest feed line.
  - `"first click on an in-progress card shows the last steps and Open feed"`: after click, `aria-expanded="true"` and an "Open feed" button that calls `onOpenItem`.
  - `"a waiting item offers Answer on the ticket, not Answer"`: link "Answer on the ticket" with the item's `externalUrl`; no "Answer" button.
  - `"a run waiting on the user offers Answer"`.
  - `"collapsing a column turns it into a strip, and the toolbar toggle agrees"`: click the column's collapse button; the toolbar toggle for it has `aria-pressed="false"`; the strip shows the count and an expand button.
  - Ported from Queue tests: budget-held note, ticket sync failed note, stuck run note.
  - In `useBoardPrefs.test.ts` (Review Focus 3): `"junk in storage falls back to the defaults"`: set the key to `"{not json"`, and in a second case to `{ hidden: ["nope"], window: "1y" }`; both give `hidden` empty and window `"3d"`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement to `screens/02-project-board.png`, `02b-...collapsed-columns.png` and `source/Board.dc.html`, with the spec's board rules. Cards are buttons or contain buttons, never clickable divs. Columns stack vertically below 900 px. Deleting `ProjectPage` removes the project chat's only home until Task 8's floating chat button, so `ProjectLayout` keeps a plain "Chat" button that opens the existing `ChatPanel` in a side panel; Task 8 replaces it with `FloatingChat`.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: project board".

### Task 6: Item data hook and agent sidebar contents

**Files:**
- Create: `factory/web/src/item/useItemDetail.ts`, `item/AgentSidebar.tsx`, `item/PlanBar.tsx`, `item/ActivityFeed.tsx`, `item/SidebarActions.tsx`, `item/ItemDetails.tsx` (the collapsed Details section), with CSS modules
- Modify: `factory/web/src/components/StopWorkDialog.tsx` (restyle only; keep its behaviour and tests)
- Delete: `factory/web/src/pages/ItemDetail.tsx` and `pages/ItemDetail.test.tsx` after porting every test to `item/AgentSidebar.test.tsx`
- Test: `factory/web/src/item/AgentSidebar.test.tsx`

**Interfaces:**
- Consumes: `api.getItem`, `api.steer`, `api.stopWork`, `api.getTicketStatuses`, `StopWorkDialog`; `StatusShape`, `boardColumn`.
- Produces:
  - `useItemDetail(itemId: string): { data: ItemDetailResponse | null; error: string | null; reload(): void }`: the polling, feed merging (`mergeFeed`, `MAX_FEED_LINES` 2,000) and poll intervals (2 s active, 10 s held) moved out of today's `ItemDetail.tsx` unchanged.
  - `AgentSidebar({ itemId, onClose }: { itemId: string; onClose(): void })`.
  - `PlanBar({ run }: { run: Run | null })`: five steps labelled Setup, Plan, Build, Review, PR from `RunStage`.

- [ ] **Step 1: Write the failing tests.** Port every test in `ItemDetail.test.tsx` to render `<AgentSidebar itemId="i1" onClose={...} />`, keeping their assertions about behaviour (start, stop dialog, answer, budget answer, nudge, retry, retry sync, past runs, model calls, triage events, feed paging) and updating only selectors that depended on old markup. Add:
  - `"the plan bar marks done steps and the current one"`: a run at stage `review` has Setup, Plan and Build marked done and Review marked current (`aria-current="step"`).
  - `"the tiles show agent, running time and cost; there is no changes tile"`.
  - `"feed lines carry their kind"`: `phil`, `agent`, `error`, `user`, `ticket` lines each render with their mark; the newest line of an active run is labelled "now".
  - `"Details are collapsed until opened"`: the model calls table isn't visible until "Details" (`aria-expanded`) is clicked.
  - `"there is no Pause"`.
- [ ] **Step 2:** Run the tests. Expected: FAIL.
- [ ] **Step 3:** Implement to `screens/03-agent-detail.png` and `source/Agent.dc.html`, with the spec's sidebar rules.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: agent sidebar replaces the item page".

### Task 7: Three-pane item view: stacked lanes, chat, sidebar

**Files:**
- Create: `factory/web/src/board/StackedLanes.tsx`, `pages/ItemView.tsx`, CSS modules
- Modify: `factory/web/src/App.tsx` (`/projects/:id/items/:itemId` renders `ProjectLayout` + `ItemView`)
- Test: `factory/web/src/pages/ItemView.test.tsx`

**Interfaces:**
- Consumes: `placeItems` (Task 3), `useProjectContext` (Task 5), `AgentSidebar` (Task 6), `ChatPanel` (restyled in Task 8; use as is here).
- Produces: `StackedLanes({ items, selectedItemId, onOpenItem })`: one lane per column with a `−/+` collapse button (`aria-expanded`), one-line rows, the selected row outlined blue (`aria-current="true"`), and a "Full board" link to `/projects/:id`.

- [ ] **Step 1: Write the failing tests:** `"the item view shows lanes, chat and the sidebar"`; `"the viewed item is marked current in its lane"`; `"closing the sidebar returns to the board"` (location becomes `/projects/p1`); `"choosing another row switches the sidebar"`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Sidebar slides in (24 px plus fade, 350 ms) and pushes the chat; below 1100 px the sidebar takes the full width with a close button.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: three-pane item view".

### Task 8: Chat restyle, Home and the floating chat button

**Files:**
- Modify: `factory/web/src/components/ChatPanel.tsx` (restyle; behaviour unchanged), `components/ChatPanel.test.tsx` (selectors only)
- Create: `factory/web/src/home/Home.tsx`, `home/ChannelTabs.tsx`, `home/ProjectCard.tsx`, `home/BoardBar.tsx`, `components/FloatingChat.tsx`, CSS modules
- Modify: `factory/web/src/App.tsx` (`/` renders `Home`), `pages/ProjectLayout.tsx` (adds `FloatingChat`)
- Test: `factory/web/src/home/Home.test.tsx`, `components/FloatingChat.test.tsx`

**Interfaces:**
- Consumes: `isActiveProject`, `placeItems`, `projectTone`, `projectChip` (Task 3); `useLiveLines` (Task 5); `ChatPanel`.
- Produces:
  - `defaultChannel(projects: Project[], itemsByProject: Record<string, QueueItem[]>): string | null`: the first active project with a Needs you item, else the active project whose items have the latest `updatedAt`, else the first active project, else null.
  - `BoardBar({ placed }: { placed: Record<Column, QueueItem[]> })`: the segmented bar (every column including Next up and Done) with the legend and counts; empty segments are omitted.
  - `FloatingChat({ project, waiting }: { project: Project; waiting: number })`: a button labelled "# <name>" with "N questions waiting" and a red ▲ when `waiting > 0`; opens the project chat in a right-hand panel.

- [ ] **Step 1: Write the failing tests:**
  - `"Home opens on the project that needs you"` and `"…otherwise on the most recently active project"`: unit tests for `defaultChannel`.
  - `"channel tabs list active projects only, with a red marker when one needs you"`: an archived project has no tab; the needing project's tab contains the Needs you shape.
  - `"switching a tab switches the chat"`: the ChatPanel connects to the new project's socket.
  - `"a project card shows its chip, bar, NOW and RECENTLY"`: NOW lists the building item's live line and the Needs you item; RECENTLY lists up to 3 merged items, newest first, with relative times.
  - (Review Focus 5) `"with no active projects Home shows the empty state"`: text "No active projects yet." and an "Add project" link; no tablist.
  - `"the floating chat button shows waiting questions"`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement to `screens/01-home.png` and `source/Bauhaus.dc.html`. "N agents online" is omitted. Phil's messages use the avatar with no bubble; the user's are right-aligned `--raised-2` bubbles; the thinking state uses `DotWave variant="thinking"`. Columns stack below 1000 px.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: Home with project chats and cards".

### Task 9: Projects list

**Files:**
- Create: `factory/web/src/projects/ProjectsPage.tsx`, `projects/ProjectRow.tsx`, CSS modules
- Delete: `factory/web/src/pages/Projects.tsx`
- Modify: `factory/web/src/App.tsx` (`/projects`)
- Test: `factory/web/src/projects/ProjectsPage.test.tsx`

**Interfaces:**
- Consumes: `isActiveProject`, `placeItems`, `projectChip`, `projectTone`, `BoardBar`, `api.getSpend` (month `byProject`).
- Produces: `ProjectsPage`, with tabs "Active N" and "Archived N" (`?archived=1`), a "Search active projects" (or "Search the archive") input filtering by name and description, a "+ Add project" button linking to `/projects/new`. Each row is a link to the board.

- [ ] **Step 1: Write the failing tests:** `"rows show repo, source, building count, last activity, month spend and chip"`; `"the Archived tab lists only archived projects, dimmed"`; `"search filters the current tab"`; `"a paused project shows Paused"`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement to `screens/04-projects-list.png` and `source/Projects.dc.html`. The table scrolls horizontally below 900 px.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: projects list".

### Task 10: Add project, project Settings, Docs and links

**Files:**
- Create: `factory/web/src/projects/AddProjectModal.tsx`, `projects/IconPicker.tsx`, `projects/LinksEditor.tsx`, `projects/ProjectSettingsPage.tsx`, `projects/ProjectLinksPage.tsx`, CSS modules
- Delete: `factory/web/src/pages/ProjectForm.tsx` after porting `ProjectForm.test.tsx` to `ProjectSettingsPage.test.tsx` and `AddProjectModal.test.tsx`
- Modify: `factory/web/src/App.tsx` (`/projects/new` renders `ProjectsPage` with the modal open; `/projects/:id/settings`, `/projects/:id/links`)
- Test: `factory/web/src/projects/AddProjectModal.test.tsx`, `projects/ProjectSettingsPage.test.tsx`

**Interfaces:**
- Consumes: `api.createProject`, `api.updateProject`, `api.archiveProject`, `api.getTicketSync`, `ICON_NAMES`, `ProjectIcon`.
- Produces: `IconPicker({ value, onChange })` (eight `aria-pressed` buttons labelled by icon name); `LinksEditor({ value, onChange })` (rows of name and URL, "+ Add a link", remove buttons; rejects non-http(s) URLs before save).

- [ ] **Step 1: Write the failing tests.** Port every `ProjectForm.test.tsx` case to the page that now holds that field (source fields and description/icon/instructions/links to the modal; spec, policy, ticket sync mapping, models, action mode, build budget, registries, pause to Settings), keeping their assertions on request bodies. Add:
  - `"the modal offers Linear and GitHub Issues only"`.
  - `"the preview card follows the name and icon"`.
  - `"Create sends icon, description, links and instructions as contextMd"`.
  - `"a javascript: link is refused before saving"`.
  - `"Archive is refused while work is in progress"`: stub 409 with `"Stop these first: ENG-1"`; the message is shown.
  - `"an archived project offers Unarchive"`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement the modal to `screens/05-add-project.png` and `source/AddProject.dc.html` (Mantine Modal; no Connected/Not connected notes; repository is a text field `owner/name`). The "When you create it" list reads: "A chat opens for the project", "Phil reads new tickets with the label", "The board fills as tickets arrive". Settings uses the Settings screen's card-and-row style.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: add project, project settings, docs and links".

### Task 11: Settings and History

**Files:**
- Modify: `factory/web/src/pages/BudgetSettings.tsx`, `pages/NotificationSettings.tsx`, `components/SettingsNav.tsx` (restyle to `source/Settings.dc.html`; behaviour unchanged; test selectors only)
- Create: `factory/web/src/history/HistoryPage.tsx`, CSS module
- Modify: `factory/web/src/App.tsx` (`/history`, `/projects/:id/history` renders `HistoryPage` with the project filter fixed)
- Test: `factory/web/src/history/HistoryPage.test.tsx`

**Interfaces:**
- Consumes: `api.listProjects`, `api.listItems`, `boardColumn`, `mergedTime`, `DEFAULT_DONE_WINDOW`.
- Produces: `HistoryPage({ projectId? })`: ended items (`merged`, `stopped`, `dropped`, `failed`) newest first, with filters for project (when not fixed) and outcome; each row links to `/projects/<p>/items/<id>`.

- [ ] **Step 1: Write the failing tests:** `"history lists ended items newest first across projects"`; `"the outcome filter narrows the list"`; `"a project's history shows only its items"`; `"settings nav has Budget and Notifications only"`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: settings restyle and history".

### Task 12: Spend popover, search and budget banner

**Files:**
- Create: `factory/web/src/shell/SpendPill.tsx`, `shell/SpendPopover.tsx`, `shell/ProjectSearch.tsx`, CSS modules
- Modify: `factory/web/src/shell/Header.tsx`, `components/BudgetBanner.tsx` (restyle; its test selectors only)
- Test: `factory/web/src/shell/SpendPopover.test.tsx`, `shell/ProjectSearch.test.tsx`

**Interfaces:**
- Consumes: `api.getSpend`, `api.listProjects`, `api.getBudgetSettings` (thresholds), `ProjectIcon`.
- Produces: `SpendPill` (bars icon and the month's spend, `aria-expanded`, opens `SpendPopover` in a Mantine Popover, 440 px); `ProjectSearch` (combobox over active projects; Enter or click navigates to `/projects/<id>`).

- [ ] **Step 1: Write the failing tests:** `"the pill shows this month's spend"`; `"the popover shows the month against its limit, the threshold marker, the week and spend by project"`; `"there is no System tab"`; `"Escape closes the popover"`; `"search finds active projects only and opens the board"`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement to `screens/01c-home-spend-popover.png` and `source/Health.dc.html` (Spend tab content only). The spend breakdown by step and model may appear as a compact list under spend by project.
- [ ] **Step 4:** Run `npm test && npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit: "Factory web: spend popover, search and banner".

### Task 13: Finishing pass: mobile, motion, accessibility, visual check

**Files:**
- Modify: whatever the checks below turn up.
- Remove: any Mantine import of a layout or typography component left anywhere in `factory/web/src` (Global Constraints).

- [ ] **Step 1:** `grep -rn "from \"@mantine/core\"" factory/web/src` and confirm only the allowed components remain. Fix any others.
- [ ] **Step 2:** Run the app (`npm run dev` in `factory/web` with `wrangler dev` in `factory/worker`, local D1 migrated with 0010) and compare each screen at 1440 px against its PNG in `docs/design/factory-ui/screens/`, then at 390 px for stacking, wrapping and horizontal table scroll. Use Playwright through the browser tools for screenshots. Fix differences in spacing, colour, type and copy.
- [ ] **Step 3:** With reduced motion emulated, confirm no loop runs (grid drift, waves, blink, bob).
- [ ] **Step 4:** Check contrast of every text colour against its background (≥ 4.5:1) and that icon-only buttons have labels (run axe through Playwright if available, else inspect).
- [ ] **Step 5:** Walk the spec's capability list end to end in the running app and tick each one.
- [ ] **Step 6:** Run both test suites and typechecks. Expected: PASS.
- [ ] **Step 7:** Commit: "Factory web: mobile, motion and accessibility pass".
