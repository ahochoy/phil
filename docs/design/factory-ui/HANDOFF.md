# Phil: UI Design Handoff

The web interface for Phil, an AI software factory. Phil is an orchestrator agent that you chat with. He coordinates coding agents (Claude Code, Pi, and a custom Phil agent) that run asynchronously in cloud sandboxes. Each agent works on tickets pulled from a project's ticket source.

This folder holds everything needed to build the UI:

| Path | What it is |
|---|---|
| `HANDOFF.md` | This spec. Start here. |
| `Phil-UI-Handoff.pdf` | The same screens as a visual walkthrough, for people. |
| `screens/*.png` | One PNG per screen and per key state, rendered at 1440 px wide. |
| `source/*.dc.html` | The design source for each screen: plain HTML with inline styles. Treat it as the exact reference for spacing, color and copy (see "Reading the source files"). |
| `assets/phil-avatar.png` | Phil's avatar, the clay blob (transparent PNG). |
| `assets/project-icons/*.svg` | The eight organic project icons. They use `currentColor`. |
| `assets/plus-tile.svg` | An alternate plus-sign tile for the background grid. It is not used by default. |

Primarily a desktop app (designed at 1440 px), but it must work on mobile: side columns stack, toolbars wrap, and wide tables scroll horizontally.

---

## 1. Product model

- **Phil**: the orchestrator. You talk to him in chat by text, and later by voice. He can report on work and also act on it: start tickets, pause agents, answer questions, pass messages to agents.
- **Project**: a GitHub repository plus a ticket source, with metadata (name, internal description, icon, instructions for Phil, docs and links). A project is either active or archived.
- **Channel**: a chat context. `# general` covers all projects; each *active* project gets its own channel (`# householder`). It's one chat surface, and the channel sets Phil's scope. **The channel follows you:** opening a project switches the chat to that project's channel. You can still switch channels by hand.
- **Ticket and agent run**: a ticket from the source, picked up by a coding agent. Every in-progress card represents one agent run.
- **Work can start from:** a Linear label (`phil`), a comment on a ticket or a PR, or a request in chat.
- **Single user** for now.

### Board states (in order)

| State | Shape | Color | Meaning |
|---|---|---|---|
| Incoming | triangle pointing right ▶ | `#7A808A` | New tickets that haven't been queued yet |
| Next up | hollow ring ○ (2 px stroke) | `#2D6BF5` | The ordered queue Phil works through |
| In progress | filled circle ● | `#2D6BF5` | An agent is working on it |
| Needs you | triangle pointing up ▲ | `#E5432F` | Blocked on the user |
| In review | triangle pointing down ▼ | `#FFCF24` | A PR is open |
| Done | square ■ | `#6B7079` | Merged or marked done |

The shape carries the meaning. Color supports it, but never carries the meaning on its own. Use these shapes everywhere a status appears: column headers, legends, live lines, channel badges and alerts.

**Done window:** the Done column shows only items merged or marked done within a window the user picks: 24 hours, 3 days, 7 days or 30 days. Older items live in History.

**Next up:** an ordered list with drag-to-reorder. Phil handles items mostly in sequence, with a per-project concurrency setting (the mock shows "2 at a time"). Item #1 is highlighted and labeled "Starts next". "Ask Phil to plan the next 5" fills the queue.

---

## 2. Design tokens

### Color

```
--bg:            #08090A   page background
--surface-1:     #0B0C0F   chat panel, list containers
--surface-2:     #0D0E11   cards, sidebars
--surface-modal: #0F1014   modals
--popover:       rgba(16,17,21,0.96)
--raised:        #16181C   active nav, selected tab
--raised-2:      #1C1E22   user chat bubble, tab-on, subtle fills
--border-1:      #16181C   hairlines inside panels
--border-2:      #1C1E22   card borders
--border-3:      #23262B   input and button borders
--border-4:      #2A2D33   neutral chip borders

--text-1:  #F2F3F5   primary
--text-2:  #C9CCD3   secondary, links
--text-3:  #9AA0AA   tertiary, helper text
--text-4:  #8A8F98   mono labels, timestamps (lowest contrast allowed)
--text-5:  #5A5E68   separators only, never body text

--blue:    #2D6BF5   in progress, live activity, additions
--blue-lt: #6E9BFF   blue text on dark, diff +
--red:     #E5432F   needs you, destructive
--red-lt:  #F08A7C   red text on dark, diff −
--red-bg:  #160C0B   needs-you card fill
--yellow:  #FFCF24   in review, φ mark, voice button, warnings
--gray:    #7A808A   incoming
--done:    #6B7079   done
```

The palette is Bauhaus primaries (blue, red, yellow) on near-black. Primaries carry meaning; everything else is grayscale. No gradients on surfaces.

### Typography

- **Inter** 400, 500, 600 for all UI text.
- **JetBrains Mono** 400, 500 for ticket IDs, timestamps, counts, code, diffs, and small uppercase labels.
- Scale:
  - page title: 32/600, −0.02em
  - modal title: 20/600
  - section title: 15 to 18/600
  - chat body: 16/1.55
  - body: 14
  - card text: 13 to 14
  - meta: 12
  - mono labels: 10 to 11, uppercase, letter-spacing 0.06 to 0.08em

### Shape and spacing

- Radius:
  - 4 px: status chips
  - 6 to 8 px: buttons and inputs
  - 10 px: cards
  - 14 to 18 px: panels and modals
  - 50%: avatar and voice button
- Page padding 24px 36px. The gap between major regions is 24px; between cards, 10 to 16px.
- 1 px borders. Shadows only on floating layers (popover, modal, floating chat button).

### Logo

The yellow **φ** (24 px, `#FFCF24`) followed by the word **phil** (20/600, −0.02em, `#F2F3F5`), vertically centered with a 9 px gap. There's no tagline. It links to Home. φ stands for a phase angle, which ties into the sine-wave motion.

### Project icons

There are eight organic blob shapes in `assets/project-icons/`: pebble, bean, drop, clover, cloud, kidney, star and wave. The user picks one; there is no color picker.

- **White (`#F2F3F5`) by default.**
- **Red** when the project needs the user.
- **Yellow** when work is waiting for review.
- **Gray (`#6B7079`)** when archived.

Current mock data: Householder uses pebble, Mediaplex bean, HoChoy Biz star, and the archived Phil CLI drop.

---

## 3. Motion

Motion should feel calm and alive, like an operating system that is quietly working. Respect `prefers-reduced-motion`: turn off the drift and wave loops and keep static states.

1. **Background dot grid** (every full screen): a layer that sits behind the content (`position:absolute; inset:0; z-index:-1`, with the root set to `isolation:isolate`).
   - Dots: `radial-gradient(circle, rgba(242,243,245,.14) .7px, transparent 1.1px)` at a **12 px** grid.
   - Mask: two soft radial patches plus an 18% baseline, so only some areas glow. The patches drift over **24s, ease-in-out, infinite alternate**.
   - Cards keep their solid fills; the grid only shows in gaps and margins.
   - The exact CSS is in any `source/*.dc.html` file: look for `.bgx` and `@keyframes drift`.
2. **Dot sine wave**: the loading, thinking and progress indicator. It's a row of 3 px dots, each with `@keyframes sine { 0%,100% { translateY(-4px); opacity:.35 } 50% { translateY(4px); opacity:1 } }`, 1.2s ease-in-out infinite, with animation-delay staggered by −0.09s per dot.
   - **Thinking:** about 10 to 12 blue dots next to Phil's avatar, plus a mono status line.
   - **Speaking** (loud mode): about 22 yellow dots, 5 px, with bigger swings (±9px, scale .8 to 1.1, 0.9s).
   - **Loading:** about 9 gray dots centered in an empty panel.
   - **Progress:** a long row with dots lit blue up to the percentage and the rest dim (`#2A2D33`). The wave keeps moving while the percentage holds.
   - See `screens/08-motion-dot-wave.png` and `source/Motion.dc.html`.
3. **Live dot**: small status shapes on in-progress lines blink with opacity .35 to 1 over 1.6s.
4. **Entrances**:
   - Popover: fade plus 6 px drop plus scale .98 to 1, 250ms.
   - Agent sidebar: slide 24 px from the right plus fade, 350ms.
   - New feed and chat lines: rise 6 to 8 px plus fade, 500 to 600ms.
5. **Phil avatar** (floating chat button): a gentle 4s bob (±5 to 6px).
6. **Typing caret** in a live diff: 1s step blink.

---

## 4. Global layout and shell

- **Header**, on every main screen:
  - left: the logo, then nav (Home, Projects, History) or breadcrumbs (`Projects / ◆ Householder`)
  - right, in order:
    - **menu-bar items**, a pill group of CPU % with a pulse icon and cycle spend with a bars icon
    - search
    - notification mode (Loud)
    - the settings gear
- **Menu-bar popover** (`screens/07*`, `source/Health.dc.html`): opens anchored under the menu-bar items, 440 px wide, like a macOS menu-bar widget. It has two tabs:
  - **System:**
    - status line
    - four sparkline tiles: CPU, memory, model latency, queue
    - agent sandboxes: one row per agent with ticket, CPU bar (yellow above 65%) and memory
    - services: GitHub rate limit, Linear webhooks, model provider errors, sandbox pool
  - **Spend:**
    - cycle total against budget, projected end, and an 80% alert marker
    - daily spend bars, with the spike in yellow
    - spend by project, with icons
    - tiles for model tokens, compute, and cost per merged PR

  Clicking the other menu-bar item switches tabs. Clicking the same one, or outside, closes the popover. All the numbers are placeholders: wire them to whatever the sandboxes and model provider actually report.
- **Search** covers active projects only by default. Archived projects are a separate search context, under Projects → Archived or "Search the archive".
- **Notifications:** loud mode plays a ding and Phil speaks a short summary. Otherwise, use toasts and badges: a red ▲ on the channel tab and on the floating chat button.

---

## 5. Screens

### 01 Home (`screens/01-home.png`, `source/Bauhaus.dc.html`)
A two-column split; on mobile the columns stack.
- **Left: chat with Phil.** This is the prominent element.
  - **Channel tabs** run across the top: `# general`, then each active project's channel, with a red ▲ when the channel needs attention. "6 AGENTS ONLINE" sits on the right of the tab row.
  - **Messages:**
    - Phil's messages show the avatar, with no bubble.
    - Your messages are in `--raised-2` bubbles, aligned right.
    - Phil can include **inline action buttons**, such as "Use Resend" and "Use Loops", that answer a Needs you item.
    - A status line with the dot wave shows what Phil is doing right now.
  - **Composer** at the bottom: a large input and the yellow round voice button.
- **Right: active project cards.** The header reads "Active projects", with "All projects" and "+ Add project" links. Each card links to the project's board and shows:
  - the project icon (colored by attention), the name, and a status chip: Needs you (red fill), N to review (yellow fill), or On track (outline)
  - a segmented progress bar by state, with a legend and counts underneath
  - two columns: **NOW**, with live agent lines, and **RECENTLY**, with 2 to 3 items of recent work, each with a relative time

States:
- `01b-home-health-popover`: the System tab open over Home.
- `01c-home-spend-popover`: the Spend tab open over Home.

### 02 Project board (`screens/02-project-board.png`, `source/Board.dc.html`)
- **Breadcrumbs** with the project icon. On the right are links to the repo and the ticket source.
- **Sub-nav:** Board, History, Docs and links, Settings.
- **Toolbar:**
  - a **column toggle group**: one toggle per state, with its shape. All columns are on by default; a hidden column's toggle is dimmed.
  - the "Show done from" select: 24 hours, 3 days, 7 days or 30 days.
- **Columns:** Incoming | Next up | In progress | Needs you | In review | Done.
  - Each column header has a collapse icon (`‹›`). A collapsed column becomes a 44 px vertical strip showing its shape, count and rotated name; click the strip to expand it. Collapsing and the toolbar toggles share the same state, which should persist per project.
  - **Incoming cards:** ID, title, source, and a "Queue" button that moves the card into Next up.
  - **Next up rows:** order number, title, `ID · estimate`, and a drag handle. Above the list: "In this order · 2 at a time".
  - **In-progress cards:** ID, **running timer**, title, and an **agent type badge**: `CC` Claude Code, `φ` Phil agent (yellow), `π` Pi. These badges are text marks; the designer may swap in official logos. Collapsed, a card shows a live status line, such as "Running the linter", with a blinking dot.
    - **First click** opens the small expansion: an inline mini feed of the last 3 to 4 steps, plus an **Open feed** button.
    - **Open feed** opens the large expansion (screen 03).
  - **Needs you card:** red border and fill, the question, and quick answer buttons plus "Reply in chat".
  - **In review card:** a PR link with check status, in yellow.
  - **Done items:** dashed, quiet rows with the PR number. "See all in History" sits at the bottom of the column.
- **Floating chat button** at the bottom right: bobbing avatar, `# householder`, "1 question waiting", and a red ▲.

State: `02b-project-board-collapsed-columns`, with Incoming and Done collapsed into strips.

### 03 Agent detail (`screens/03-agent-detail.png`, `source/Agent.dc.html`)
The large expansion of a card. The layout is three panes: board | chat | agent sidebar.
- **Board pane**, which has shrunk: every state is shown as a **stacked lane** with one-line rows, because six columns don't fit. Each lane header collapses its lane (−/+).
  - Next up keeps its order numbers.
  - In-progress rows show the agent badge and timer.
  - The ticket being viewed is highlighted with a blue outline.
  - A "Full board" link returns to the column view.
- **Chat pane** (360 px): the project channel stays usable while the sidebar is open. The example conversation shows you asking Phil about the ticket, and Phil passing your follow-up to the agent, with the dot wave and "passing it to agent 3".
- **Agent sidebar** (about 480 to 520 px) slides in from the right. It contains:
  - a header with status, ticket ID, Linear and Branch links, and a close button
  - the title
  - four stat tiles: AGENT (type), RUNNING (timer), CHANGES (+/− lines), COST
  - a **plan bar** with five steps; done steps are blue, the current step pulses
  - the **activity feed**: time, a type icon, and the text
    - ◇ thought or note
    - ✎ edit, with a diff block
    - › command, with a terminal output block
    - φ a message relayed by Phil
    - the newest entry is "now", with a live diff and a blinking caret
  - footer actions: Pause, Files (n), and Stop (red outline)

  When open, the sidebar pushes the chat left; it does not cover it.

### 04 Projects list (`screens/04-projects-list.png`, `source/Projects.dc.html`)
- The page title, with **Active N | Archived N** tabs.
- "Search active projects" and a primary **+ Add project** button.
- A table with one row per project:
  - icon, name and description
  - repo and ticket source
  - the board bar, with legend counts
  - active agent count
  - last activity
  - cycle spend
  - status chip

  Each row links to the project's board.
- **Recently archived:** a dimmed section with a "Search the archive" link.

### 05 Add project (`screens/05-add-project.png`, `source/AddProject.dc.html`)
A modal over a dimmed projects list. It opens from the Projects list and from Home ("+ Add project").

**Fields:**
- Name.
- Repository: a select from connected GitHub.
- Description: labeled "only you see this".
- **Icon**: eight blob buttons, all white. The selected one has a white border.
- **Ticket source**: cards for Linear, GitHub Issues, Trello and Monday.com, each with a Connected or Not connected note.
  - **Connected**: show the team or repo select, plus "Start work when a ticket gets the label" (default `phil`).
  - **Not connected**: show "<Source> isn't connected yet. Connect in Settings" (`05b`).
- Instructions for Phil (optional textarea).
- Docs and links (optional): name and URL rows, plus "+ Add a link".

**Right column:**
- A live **preview card**, which updates with the name and icon.
- A "When you create it" list:
  - a channel opens
  - Phil reads the repo and docs
  - the board fills from the source

**Footer:** Cancel and **Create project**.

### 06 Settings: Integrations (`screens/06-settings-integrations.png`, `source/Settings.dc.html`)
- Left settings nav: General, **Integrations**, Agents, Notifications, Budget, Voice. Only Integrations is designed.
- Groups, as cards with rows. Each row has an icon tile, name, description, status (● Connected, Not connected, or text), and an action. Connect is the primary white button; Manage, Options and Configure are outline buttons.
  - **Code:** GitHub, with repo chips.
  - **Ticket sources:** Linear (team chips), GitHub Issues (reuses the GitHub connection), Trello, Monday.com, Jira.
  - **Agent runtimes:** Claude Code (default for new tickets), Pi, Phil agent (built in).
- Integrations use two-letter text marks as placeholders. Swap in real logos if licensing allows.

### 07 Menu-bar popover
See section 4.

### 08 Motion reference
See section 3.

---

## 6. Behaviors checklist

- [ ] The chat channel follows the current project and can be switched by hand. Project channels exist only while the project is active.
- [ ] Phil's messages can carry inline actions that resolve Needs you items.
- [ ] Board columns: all visible by default; collapse and expand from the header or the toolbar toggles; the setting persists per project.
- [ ] The Next up queue supports drag-to-reorder, "Queue" from Incoming, and "Ask Phil to plan the next 5". The concurrency limit is a project setting.
- [ ] In-progress cards show a running timer and agent type even when collapsed. First click opens the small inline feed; "Open feed" opens the agent sidebar.
- [ ] The agent sidebar pushes the chat; the board pane switches to stacked lanes.
- [ ] Done items stay visible within the chosen window (24 hours, 3, 7 or 30 days), then live only in History.
- [ ] Project icons are white; red when the project needs the user, yellow when work is in review, gray when archived.
- [ ] The menu-bar popover has System and Spend tabs; clicking outside or pressing Esc closes it.
- [ ] Search: active projects by default; the archive is a separate search.
- [ ] Notifications: loud mode (ding plus spoken summary) or quiet mode (toast plus badges), set in Settings.
- [ ] Voice: the yellow mic button; Phil's speaking state uses the yellow dot wave.
- [ ] Respect `prefers-reduced-motion`.
- [ ] Accessibility:
  - real buttons and links
  - `aria-label` on icon-only buttons
  - `aria-pressed` and `aria-expanded` on toggles
  - text contrast of 4.5:1 or more (`--text-4` is the lowest allowed for text)

## 7. Reading the source files

Each `source/*.dc.html` is a self-contained HTML screen with inline styles. They come from a design-canvas tool, and three conventions differ from plain HTML:
- `{{name}}` holes are filled from the `renderVals()` method in the `<script type="text/x-dc">` block at the bottom.
- `<sc-if value="{{cond}}">` renders its children only when the condition is true. `<sc-for list="{{items}}" as="item">` repeats its children for each item.
- `<dc-import name="Health">` embeds `Health.dc.html` (the popover) inside Home.
- Images point to `phil-avatar.png` and `plus-tile.svg` in `assets/`; in the source they appear as `/_blob/...` URLs.

Use the source files for exact values. Rebuild the UI in your own stack as components (for example, StatusShape, ProjectIcon, DotWave, BoardColumn, AgentCard, AgentSidebar, ChatPanel, MenuBarPopover). Don't port the markup as is.

## 8. Placeholder content and open questions

- All names, numbers, tickets and costs are illustrative.
- Agent type marks (CC, φ, π) and integration marks are text placeholders.
- History, Docs and links, project Settings, and the other Settings sections are not designed yet.
- The "Next up" state should also appear in the progress bars on Home and Projects (not done in the mocks yet).
