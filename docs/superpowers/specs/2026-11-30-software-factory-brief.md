# Phil as a software factory: brief

Status: vision brief, 2026-11-30. It captures the overall direction. It is not yet a design: each phase below gets its own design and plan before any work starts.

## The idea

Today Phil is a command-line coding agent. You run it in a repo and it plans, builds and reviews a change while you watch, and you approve the plan along the way.

The software factory takes that same pipeline and runs it unattended in the cloud. You register a project, made up of the place its work comes from (Linear, GitHub issues, and others later) and the repository its code lives in. You pull work into a queue. Phil checks that each item is ready, works it end to end in a sandbox, and opens a pull request. You load five tickets in the evening, and in the morning there are five PRs to review.

## Why

- **Work that doesn't need you watching.** Phil's value today is capped by the hours someone sits beside it. A factory that runs overnight, off your own computer, turns a queue of well-defined tickets into reviewable PRs while you're away.
- **Process before code.** The factory keeps the order a good team uses: understand the work, plan it, design it, review the design, write tests, implement, then review again. It doesn't jump straight to code.
- **A showcase of applied AI engineering.** It brings together human-in-the-loop gates, routing with a classifier, tiered models, unattended agents in sandboxes, and two-way integration with the tools teams already use.

## How it works

1. **Register a project.** A project has a work source (a Linear team or project, or a GitHub repo's issues), a code repository, a project spec and supporting context, and a status (active, paused). Phil gets the access it needs to read the tickets and the code, comment on tickets and open PRs.
2. **Fill the queue.** You can add items directly, or ask Phil in plain language: "What's the status of the project?", "Take the next epic", "Queue the next five bugs." Phil can answer because it can see both the ticket system and GitHub.
3. **Triage each item.** Phil classifies each item by risk, and that risk sets how much review and checking the item gets.
4. **Readiness check (the quality gate).** Before any work starts, Phil checks that the item says what done looks like: acceptance criteria, designs where they're needed, and enough context. If anything is missing or contradictory, Phil comments on the ticket with exactly what it needs ("I can't start this yet. I need the acceptance criteria for X and the designs for Y") and holds the item until it's answered. It pushes back when an item can't be built as written.
5. **Order the batch.** For a batch, Phil reads the items together, works out dependencies and priority, and picks an order. It works one story at a time, and each story is its own reviewable unit.
6. **Unattended run.** In a fresh cloud sandbox, Phil clones the repo and runs the full path: plan, design, self-review by a critic, tests, implementation, and review. The readiness check takes the place of the human plan approval that today's full path has.
7. **Pull request.** Phil opens a PR linked to the ticket. If it ran into significant problems, it still opens the PR and flags its concerns in the description. It never merges.
8. **Conversation on the item and the PR.** When the readiness check has asked for more detail, you answer on the ticket ("details added"). Phil re-runs the check and starts work once it passes. When you ask for rework in a PR review, Phil picks it up, makes the changes on the same branch, and replies in the PR.
9. **Stay in sync.** Queue states mirror the ticket system, which stays the source of truth. Phil holds only the items it's actively handling (queued, waiting for answers, in progress, in review). Everything else stays in Linear or GitHub.

## What carries over from Phil today

- The LangGraph pipelines: the classifier, the quick and full paths, the architect, critic, implementer, tester and reviewer stages, and checkpointed state, so a stopped run resumes.
- Two model tiers (high for judgement, low for the work) and an optional vision model, from any supported provider.
- Keeping context small: prompt caching, short sub-agent answers, and skills that load only when a stage needs them.
- Keeping keys out of agent shells.

## Interfaces

- **Primary: a web app.** It shows the projects, the queue and each item's state, run progress and history, and the PRs. It is also where you tune the factory:
  - adjust the readiness check and the unattended run
  - inspect and reason about each sub-agent, and edit its prompts
  - register new skills
  - connect tools (MCP servers and other integrations)
- **Conversational access**, by text and later by voice: ask for status and pull work into the queue.
- **Later, after a complete end-to-end version works:** a macOS menu-bar app and a mobile app, mainly for talking to Phil from your computer or phone.

The web app is built on an existing React component library rather than designed from scratch. The working assumption is React + TypeScript on Vite. The library and framework get settled in the web app's own design.

## Infrastructure

It has to run in the cloud. The whole point is that it works on its own while your computer is off. This replaces the local-first idea in the earlier notes.

- **Decided: all in on Cloudflare (paid Workers plan).**
  - Workers serve the web app and the API.
  - Queues carry intake.
  - Durable Objects and D1 hold the state of each project and item.
  - R2 holds files and artifacts.
  - Secrets Store holds the GitHub and Linear tokens.
  - AI Gateway handles model calls.
  - **Cloudflare Containers run Phil itself:** the Python engine, packaged as a container image and driven by a Durable Object.
  - **Cloudflare Sandbox runs the code Phil works on:** one sandbox per item holds the cloned repo and runs its shell commands, tests and git. Phil's file and shell tools call into the sandbox instead of touching a local disk.
  - The split keeps untrusted repo code (tests, install scripts) out of the process that holds model access and tokens.
  - **No container ever holds a secret.** Secrets Store is bound only to the Worker and Durable Object code. Both containers start with internet off. A Worker outbound handler sees each request leaving a container, adds the right token for allowed hosts (GitHub, Linear, AI Gateway), and blocks everything else. The sandbox's allowlist adds only the package registries a project needs.
  - A Durable Object per item could also carry the item's long lifecycle with its storage and alarms, which may make Workflows unnecessary.
- **Two levels of orchestration** (to confirm in design):
  - LangGraph runs the pipeline inside a single run, as it does today.
  - Cloudflare Workflows could carry an item's longer lifecycle (readiness, waiting days for a reply on the ticket, run, PR, rework), since it can sleep and wait for events durably.
- Daytona is the fallback for the code sandbox.
- **Model access:** Cloudflare AI Gateway, which holds the provider keys (see Model keys).
- **Integrations:** GitHub (most likely as a GitHub App, for repo access, PRs and issue comments) and Linear (API plus webhooks), with an adapter layer so more sources can be added later.

## Goals

- A ticket goes from the queue to an open PR with no human in the loop, once it passes the readiness check.
- An unclear ticket never turns into a guessed implementation. It turns into a specific question on the ticket.
- Queue states are always consistent with the ticket system.
- Every stage of the pipeline can be inspected and tuned from the web app.
- Phil's efficiency principles carry over (model tiers, caching, small context), so an overnight batch has a predictable cost.
- Every run shows its tokens and estimated cost.
- A model or prompt change can be measured in eval mode before it reaches real tickets.
- Phil answers on the ticket and in PR reviews: it rechecks items once details are added, and reworks PRs when asked.

## Non-goals (for the first end-to-end version)

- Auto-merging, or deploying anything.
- Multiple pipelines running in parallel per project (a later version).
- Voice, and the macOS and mobile apps.
- A from-scratch design system.

## Anti-goals (what would make this a failure even if it technically works)

- PRs that look finished but quietly guess at unclear requirements.
- Agents reaching secrets or production systems from their sandboxes.
- A queue that drifts from Linear or GitHub, so you can't trust either one.
- Overnight runs that burn money with no budget or visible cost.

## Proposed phases

Each phase ships something usable on its own and gets its own design:

0. **Spikes:**
   - Phil's Python engine as a Cloudflare Container, with its file and shell tools routed to a Cloudflare Sandbox, measuring the cost of each remote tool call
   - a durable checkpointer outside the container, and resuming after a host restart
   - AI Gateway in front of Phil's providers, with cost data
   - secrets and egress: Secrets Store bound to the Durable Object, tokens added by the outbound handler, and a deny-by-default allowlist for each container (git over HTTPS included)
1. **Projects and intake:** the project registry, adding items to the queue, risk triage and the readiness check, with comments back on the ticket.
2. **Unattended run to PR:** the full path in a sandbox, with the readiness check in place of plan approval, ending in a PR.
3. **Ticket sync:** two-way state sync with Linear and GitHub issues.
4. **Batches:** dependency-aware ordering, story-by-story execution, overnight runs.
5. **Eval mode:** predefined tasks on throwaway repos, with side-by-side comparison of accuracy, tokens and cost, and speed. (Budgets and cost visibility ship with phase 2, since runs spend money from then on.)
6. **Web app tuning:** sub-agents, prompts, skills and tools, editable from the UI. (The basic queue and run views ship alongside phases 1 to 3.)
7. **Later:** conversational and voice access, the macOS menu app, mobile, and multiple pipelines.

## Eval mode

Alongside the factory that works real tickets, there is an **eval mode** for testing changes to models, prompts or pipeline settings before they touch real work.

- It runs a fixed set of predefined tasks against throwaway repositories. Each run creates a fresh git repo inside the sandbox, so nothing reaches GitHub or the ticket systems.
- Phil works each task through the same pipeline as production. Only the source of the tasks and the destination of the output are swapped.
- It measures and compares, per configuration:
  - **accuracy:** did the task's checks pass, and did review find problems?
  - **token efficiency:** tokens and estimated cost per task
  - **speed:** wall-clock time per task and per stage
- Results sit side by side in the web app, so a change of model or prompt is a decision backed by numbers. This builds on Phil's existing benchmarks (the classifier routing benchmark, and the caching and architect measurements in `docs/journey/`).
- Eval runs count against their own budget, separate from the factory's.

## Who it's for, and open source

- **This instance has one user: Andrew.** There are no accounts, tenancy or billing for other people, and no one else runs work on this deployment.
- **The project is open source and self-hostable.** It would be nice if anyone could clone the repo, connect their own Cloudflare account, and have their own factory running, the same way anyone can install command-line Phil from PyPI today. So the deploy story is part of the design: setup is reproducible from the repo, and any infrastructure the code depends on is declared in the repo rather than configured by hand. Promoting it publicly ("it's open source, set it up if you want to") comes later. It is a nice-to-have, not a goal of the first version.
- **Requirement (2026-12-01): infrastructure as code from the start of development.** The deploy story is no longer only a nice-to-have:
  - **Terraform is required.** It declares the whole Cloudflare setup: the AI Gateway, Secrets Store secrets, API tokens, Workers, Durable Objects, R2 and D1. Its files double as the setup documentation for anyone deploying to their own account.
  - **Docker is used where it fits.** It's there already, for the Container images of Phil and the code sandbox.
  - Secret values stay out of the repo and out of Terraform state where possible. Terraform creates the slots, and the operator supplies the values.
  - The phase 0 spikes were set up by hand, with wrangler and the dashboard. That doesn't carry over to the product.

## Budgets

- **A budget per run,** plus a rolling **weekly or monthly** budget. The exact periods get settled in the design.
- Budgets must stop runaway spending without strangling ordinary runs. The per-run cap should be generous enough that a normal ticket rarely hits it.
- **Alerts at thresholds:** a notification (email to start with) as spending crosses set points of a budget, for example 40%, 60%, 80% and 90%. The thresholds are configurable.
- **Near the limit, no new tasks.** Past a high threshold (for example 90 or 95%), Phil stops starting new tasks and sends a warning: "We're at 95% of the budget. Starting the next task would take it to about 98%." A single task shouldn't use more than a few percent of a period's budget, so Phil uses its estimate of the next task's cost when it decides.
- **At 100%, no work continues** until you raise the limit or the next period starts. Phil tells you which of the two it's waiting on.

## Cost visibility

As in Phil today, costs are visible, not hidden. Every run shows its tokens (input, output, cached) and its estimated cost, broken down by stage and model. The web app rolls these up per item, per project and per budget period.

## Model keys

- Model calls go through **Cloudflare AI Gateway**, which holds the provider keys, so neither Phil's code nor the sandboxes ever see them. The gateway also gives logging, caching, rate limits and per-request cost data that the budgets can use. (The design phase should confirm how the gateway stores keys, and whether it covers every provider Phil supports.)

## The command-line Phil

- The command-line Phil stays published and usable, but it is frozen: no further updates, in favour of the factory.
- **Decided: a monorepo.** The factory lives in this repository as its own deployable package, the same way the marketing site ships from here. The command-line package stays self-contained and is not cannibalised. The factory uses the engine without forking or gutting the CLI.
- Rough reuse estimate (about 29k lines of Python today):
  - **Reused as the core, about 40%:** the run engine, agents, contracts, routing, skills and planning.
  - **Adapted, about 15–20%:** storage, memory, workspaces (worktree to sandbox), permissions, and config.
  - **Unrelated to the factory, about 40–45%:** the terminal UI, the CLI commands, the chat terminal, setup, publishing, and local key storage.

## Open questions

- **The spikes in phase 0**, above all whether the Python engine runs well as a Cloudflare Container once every file read, edit and test goes to a separate sandbox.
