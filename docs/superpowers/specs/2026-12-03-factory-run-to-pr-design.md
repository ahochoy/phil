# Factory phase 2: unattended run to a PR, with a live item view

Status: draft, 2026-12-03. Follows phase 1 (intake, `2026-12-02-factory-phase1-intake-design.md`) and chat tools (`2026-12-02-factory-chat-tools-design.md`), both live at `factory.philagent.dev`. Brief: `2026-11-30-software-factory-brief.md`, phase 2. Spikes: `docs/superpowers/spikes/2026-12-01-cloudflare-factory-spike.md`.

## Intent

Today Phil takes an item through triage and the readiness check and stops at `ready`. Andrew wants Phil to take a ready item all the way to an open pull request without a human in the loop. While a run is going, he wants to open the item and see what is happening: its feed, whether it is stuck, and whether it needs him. He wants to answer it or nudge it from there.

Cost matters, but mostly after the fact and in total, not live per item. Totals and system usage go on a separate health screen, which is the next piece of work. This phase only records what that screen will read.

## Goals

- **Run to PR.** A ready item is built in a sandbox and ends in an open PR linked to the ticket. Phil never merges.
- **Live item view** (layout chosen: one column, feed first):
  - stages across the top: Triage, Ready, Plan, Build, Review, PR, with the current one highlighted;
  - a status line: time running and time since the last activity;
  - a "Needs you" banner, with a way to answer;
  - the live feed of meaningful steps;
  - a nudge box at the bottom.
- **Queue list line per item:** stage, time running, last activity, and a "Needs you" or "Stuck?" flag. Spend shows once the item is done.
- **Questions go where the work is:**
  - Before the build (readiness check): on the ticket, as today.
  - During the build: only in the app, on the item page or in chat.
  - After the PR is open: Phil asks nothing on its own.
- **Spend limit per item,** enforced where every model call passes.
- **A record of each run:** feed, agent transcript, stage timings, tokens and cost.

## Non-goals

- Answering questions or reworking on the PR (brief phase 3).
- The system health screen and spend totals (the next piece of work).
- A second coding agent (Claude Code, Codex), and Phil's own Python engine as a coding agent. Both come later, behind the same handoff.
- Two-way ticket state sync (phase 3), batches and dependency order (phase 4).
- Running more than one build at a time per project.

## Anti-goals

- **A secret inside a container.** Model and GitHub tokens are added by the Worker's outbound handlers. The sandbox, and the repo's own code and tests running in it, never see a token.
- **Unbounded spend.** Code in the sandbox can make model calls through the handler, so the per-item budget is enforced in the handler, not trusted to the agent.
- **A silent stall.** A run that dies or goes quiet shows as such on the item page and the queue. It never looks like it is still working.
- **Phil merges, pushes to the default branch, or force-pushes.** It only pushes its own branch and opens a PR.
- **Questions in the wrong place** (see Goals): Phil never asks on the ticket during a build, and never asks proactively after the PR.

## Constraints

- Phase 1 stack: a Cloudflare Worker with a ProjectAgent Durable Object per project, D1, LangGraph.js with the D1 checkpointer, the web app behind Access, and models through AI Gateway and OpenRouter.
- Code runs in a Cloudflare Sandbox per item. The spikes proved:
  - internet is off, and an outbound handler allowlists GitHub (git over HTTPS) and the model endpoint, adding tokens;
  - the coding agent is launched detached and finishes with an exit file;
  - container loss is survivable.
- Pi exits 0 even when its model calls failed. A run is judged from its event log (`stopReason`, `errorMessage`), never from the exit code (spike 1b, finding 3).
- Pi's session files live on the sandbox's ephemeral disk. A sandbox restart loses them unless they are backed up.
- The GitHub App needs Contents write and Pull requests write on the project's repo (today it has Contents read).
- Chat and webhooks share the ProjectAgent's serial chain. A run must not hold that chain for its whole duration.

## Approaches

- **A. Phil's own engine runs the build.** Phil's Python engine (plan, design, critic, tests, implement, review) runs in a Container, with its file and shell tools in the Sandbox.
  - Upside: fully Phil, the same path as the CLI.
  - Downside: the biggest job. The engine has to be packaged, its storage, workspaces and permissions adapted (about 15–20% per the brief), and its steps mapped to feed events. The spike also found its reviewer unreliable on cheap models.
- **B. Phil orchestrates, a coding agent builds.** Phil stays in the TypeScript Worker: it plans, hands the build to Pi in the Sandbox, reads Pi's event log, reviews the diff, sends feedback rounds, and opens the PR.
  - Upside: proven by spike 1b. The event log gives the feed, and rounds give natural points for answers and nudges.
  - Downside: the coding isn't Phil's own engine.
- **C. B now, A later behind the same handoff.** Phil's engine becomes one more coding agent the orchestrator can run.

**Andrew chose C on 2026-12-03**: build B now. The factory is the orchestrator, and Phil's coding agent will be treated like any other coding agent.

## Design

### The run, step by step

1. **Start.** When an item reaches `ready`, it starts building automatically. If the project already has a build running, the item waits in the queue, first come first served.
2. **Plan.** Phil writes a plan from the ticket and the readiness check's result: the task, acceptance criteria, a check command where one can be inferred, and the rules (stay on the branch, no secrets, no pushes).
3. **Build.** The sandbox clones the repo and creates the branch `phil/<ticket-key>`. Phil hands the plan to Pi, which runs detached. Phil polls for the exit file, reads Pi's event log, runs the check, and takes the diff.
4. **Review.** Phil reviews the diff and check results. If there are problems, it sends feedback to Pi in a new round, up to 2 feedback rounds.
5. **PR.** Phil commits, pushes the branch, and opens a PR linked to the ticket. Unresolved concerns go in the PR description, flagged. The item ends in a new state, `pr_open`, with the PR link.
6. **Failure.** If the run can't produce anything worth a PR (no diff, the agent erroring on every call, the clone failing), the item goes to `failed` with the reason, shown on the item page.

### Questions and nudges

- **Questions from Phil.** While planning or reviewing, Phil may decide it needs Andrew. For example: "tests for the old login flow fail; keep or remove them?"
  - The run pauses at a round boundary, and the item shows "Needs you" with the question.
  - Andrew answers on the item page (or in chat about the item). The answer is added to the next round's brief.
- **Nudges.** Andrew can send direction at any time ("use the existing Redis client"). A nudge is queued and delivered to the agent at its next round. Pi can't take input mid-command, so a nudge never interrupts a running command. The feed shows when the nudge was sent and when it was delivered.
- **Stop.** Andrew can stop a run from the item page. Phil kills the agent, keeps the branch unpushed, and marks the item stopped.

### Stuck and dead

- **"Stuck?"** shows when a running item has no feed activity for 5 minutes. It is a hint only; Phil takes no automatic action.
- **A missing exit file plus a dead sandbox** means the run was lost. Phil resumes from the last completed round when it can (Pi's session backed up after each round), or restarts the round from its brief. The feed says so.

### Spend limit

- Each item has a budget: $5 by default, set per project in the project form.
- The sandbox's outbound handler counts the cost of every model call for that item (the spike's handler-side count, the source of truth). Phil's own model calls count too.
- When a call would go past the budget, the handler refuses it. The run pauses with "Needs you: budget reached ($5.00)". Andrew can raise that item's budget and resume, or stop.

### The feed

One line per meaningful step, newest last, live over the existing WebSocket. Examples:
- stage changes;
- "branch phil/hha-142 created";
- each file the agent edited (path and +/− lines);
- each command it ran with its outcome (for tests, "41 passed, 3 failed");
- Phil's review verdict per round;
- questions, answers, nudges sent and delivered;
- budget events;
- "PR #57 opened".

Raw tool output stays in the transcript, not the feed.

### What a run records

- A `runs` row per attempt: item, start and end, stage timings, outcome, branch, PR number and URL, rounds, budget and spend.
- Run events: the feed lines.
- The agent's JSON event log, stored as the transcript for later review and evals.
- Model calls (existing `model_calls`), tagged with the run, and tokens and cost per call from the handler.

The health screen (next piece) reads these for spend over time.

### Item view and queue (web)

- **Item page,** in the chosen one-column, feed-first layout: stages, the status line, the "Needs you" banner with answer, the feed, and the nudge box. A finished run shows its outcome, duration and total spend, and keeps the feed.
- **Queue list:** one line per item, showing stage, time running, last activity, and a "Needs you" / "Stuck?" flag while running, or the outcome, duration and spend when done.

### Risk path

Phase 1 promised high-risk items "deeper review in phase 2". Andrew decided on 2026-12-03:
- **Quick and full:** as above. Up to 2 feedback rounds and a normal PR.
- **High-risk:**
  - up to 3 feedback rounds;
  - review on a stronger model;
  - the check must pass, or Phil must explain in the PR why it doesn't;
  - the PR opens as a **draft**, with no stop before it.

  Andrew looks at the draft. If he's happy, he marks it ready for review himself. If not, he closes it and sends Phil back to rework.
- **Rework after a closed draft (call):** rework conversation on the PR is phase 3. Until then, "going back to Phil" means pressing **Retry** on the item with a note (delivered like a nudge) saying what to change. The retry starts from the brief plus the note, on a new branch (`phil/<key>-2`).

### Decisions settled after the builder check

Marked "(call)" where Claude decided and Andrew should check.

- **Dependencies and the check.** This is answered by the brief: the sandbox's allowlist adds only the package registries a project needs.
  - A project lists its registries in its settings (npm, PyPI, …), and the sandbox's outbound handler allows those hosts with no token added.
  - The image carries node, git, Python and Pi. Installing the dependencies is the plan's first step.
  - If the check can't run, the feed and the PR description say so, and the review judges the diff alone.
- **Ticket changes during a run (call).**
  - Closing the ticket or removing the `phil` label stops a running build. It kills the agent, pushes nothing, and drops the item, as it does today in intake.
  - Edits, comments and `@phil recheck` during a build are shown in the feed and delivered to the agent at its next round, like a nudge. Readiness is not rerun.
  - After `pr_open`, closing or unlabelling the ticket drops the item and leaves the PR as it is.
- **Retry (call).**
  - A `failed`, `stopped` or budget-stopped item shows a **Retry** button. So does a `pr_open` item whose PR was closed without merging. A retry is a new `runs` row with a fresh sandbox.
  - If the previous branch was pushed, the new attempt uses `phil/<key>-2`, `-3`, and so on. A stopped run's unpushed work is discarded.
- **Budget scope (call).**
  - The $5 is per run attempt. Triage and readiness spend doesn't count against it, but it still shows in the item's total.
  - Raising the budget applies to that attempt.
- **The build slot while waiting (call).**
  - A run paused on "Needs you" or on its budget gives up the project's build slot, and the next item starts. Its sandbox sleeps.
  - When answered, it takes the slot again when free.
  - Only one build is *actively running* per project at a time.
  - A paused run waits indefinitely. It holds no slot and its sandbox sleeps, so waiting costs nothing.
- **What Phil writes on the ticket and the PR (call).**
  - On the ticket, two short comments: "Started building" and "PR opened: <link>". No questions.
  - The PR body names the ticket key and links the ticket as a plain reference ("Ticket: HHA-142"). It doesn't use closing keywords (`Fixes`, `Closes`), so merging doesn't move the ticket (state sync is phase 3).
- **Existing `ready` items and paused projects (call).**
  - Only items that reach `ready` after this ships start on their own. Items already `ready` show a **Start build** button.
  - Pausing a project stops new builds from starting. A running build finishes its current round, then pauses until the project is unpaused.

## What's left to the builder

- Where the run's orchestration lives: a run Durable Object per item, alarms on the ProjectAgent, or Cloudflare Workflows. It must not hold the ProjectAgent's serial chain for the whole run, and it must survive restarts.
- The Sandbox SDK line (`@cloudflare/sandbox` stable as in the spike, or `@next`), the image (from spike 1b: node, git, Pi), and the model Pi uses.
- How Pi's session is backed up between rounds, and how resume works after a lost sandbox.
- Plan and review prompt wording; how a check command is inferred; feed line wording.
- The exact item states and migration, keeping existing states and phase 1 behaviour working.
- How the item page receives live updates (extend the chat WebSocket, or a per-item one).
