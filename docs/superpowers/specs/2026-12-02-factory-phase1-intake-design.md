# Software factory, phase 1: projects and intake — design

Status: design, 2026-12-02. It builds on the brief (`docs/superpowers/specs/2026-11-30-software-factory-brief.md`) and the phase 0 spikes (`docs/superpowers/spikes/2026-12-01-cloudflare-factory-spike.md`). Phase 1 is intake only: it ends with an item that is **ready and queued**, or **held** with its questions posted on the ticket. Nothing in this phase writes code or opens a PR.

## Intent

Phil the orchestrator is the hero product: a factory that takes work from the tools a team already uses and turns it into reviewable PRs, using whichever coding agent suits the job. Phase 1 builds its front door. Work arrives three ways, and every item gets the same treatment before anything is built:
- Phil sorts it by risk.
- Phil checks it says what "done" looks like.
- If it doesn't, Phil asks, on the ticket, exactly what it needs.

**Success:** an unclear ticket becomes a specific question, never a guess. A clear one reaches the queue with no human step.

## Goals

- **Register a project:** a ticket source (a Linear team or project, or a repo's GitHub issues), a code repository, a project spec and context, and a status (active or paused).
- **Three ways in, one queue:**
  1. **On a ticket:** mention `@phil` in a comment, or add the `phil` label, on a Linear issue or a GitHub issue.
  2. **In the web app's chat:** you describe a task and talk it through with Phil, as Phil's intake does today. Phil then searches the project's ticket system. If it finds a matching ticket, it comments on it with what was agreed and queues it. If not, it files a new ticket and queues that.
  3. **Re-entry:** once Phil is holding an item, a reply on the ticket (an answer, or "details added") makes Phil run the check again.
- **Risk triage sets the path, never a gate:**
  - Each item gets one of three paths: **quick**, **full** or **high-risk**, with the reasons.
  - The high-risk path makes the readiness check stricter in phase 1, and its review deeper in phase 2.
  - Risk never stops an item: the human gate is the PR, which Phil never merges.
- **Readiness check:**
  - An item is ready when it has testable acceptance criteria, any designs it needs, and no open question whose answer would change the work.
  - **Designs are checked for presence only** (decided). A Figma link, attached images, a Google Drive link, or wording that says where the designs are all count. Phil doesn't open or look at designs in phase 1; a vision check may come later.
  - High-risk items must also have the project's security rules and policies settled for the change.
  - When something is missing, Phil posts at most 3 specific questions on the ticket and holds the item until it's answered.
- **Short exchanges on tickets:** a `@phil` mention gets a relevant reply in the same thread, such as picking the item up, re-checking it, or giving its status. These are not open-ended conversations.
- **Visible cost:** every item shows the tokens and estimated cost of its intake.
- **Infrastructure as code:** Terraform declares every Cloudflare resource, and its files are the setup documentation.

## Non-goals (phase 1)

- PRs: opening, reviewing or reworking them, and `@phil` on a PR. That's phase 2.
- Running any coding agent, or any sandbox. Phase 1 needs no containers at all.
- Ordering a batch, and dependencies between items (phase 4).
- Full two-way sync of ticket states (phase 3). Phase 1 reads tickets, comments, and adds or removes the `phil` label. It drops an item when its ticket is closed or the label is removed.
- Trello and other sources. The adapter interface must allow them, but they aren't built.
- Enforcing budgets (phase 2, per the brief). Phase 1 records cost and caps each step's model calls.
- Voice, mobile, and editing prompts from the UI (phase 6).
- Reading project context from the repository or from Linear documents. Phase 1 uses the web form only (decided). See Project context.
- Looking at designs. Phase 1 only checks that they're present.

## Anti-goals

- A ticket judged ready because it was vague in a way the check missed. A guessed requirement is worse than a question.
- Phil talking to itself: replying to its own comments, or looping between a webhook and its own reply.
- A comment from Phil on the wrong ticket. When chat intake matches an existing ticket, the match must be right.
- Queue state that disagrees with the ticket: Phil says "held" on the ticket but "ready" in the web app.
- Secrets in the browser, in logs, or in Terraform state where that can be avoided.

## Constraints

- **Cloudflare only,** on Workers Paid: Workers, Durable Objects, D1, Secrets Store, AI Gateway, Access. Daytona and other clouds are not used.
- **TypeScript** for the orchestrator, API and web app. Parity with the Python CLI is not a constraint (decided 2026-12-02): shared ideas are ported, not shared code.
- **LangGraph.js** runs the intake graph, with a checkpointer backed by **D1**.
- **Terraform** declares the infrastructure, and **Docker** is used where it fits (in phase 1 it isn't needed).
- **Single user** (Andrew): no accounts and no tenancy.
- **Model calls go through AI Gateway,** with a per-item `cf-aig-metadata` tag, as in spike 3. The gateway's cost data is incomplete for streamed Anthropic-format calls, so the Worker records usage itself from each response.

## Approaches considered

1. **Phil's Python agents in one container per project.** It reuses the CLI's intake agents unchanged, but keeps a container (and its roughly 5-second cold start) in every chat reply and ticket reply. Rejected once parity with the CLI stopped being a constraint.
2. **TypeScript on Workers with LangGraph.js (chosen).** There are no containers. The orchestrator's phase 1 work is judgement (a conversation, triage, readiness), which is model calls with structured output. LangGraph.js runs on Workers and brings checkpoints, `interrupt()` for waiting on a human, and LangSmith tracing.
3. **TypeScript with a hand-written state machine instead of LangGraph.** Lighter, but it would re-create checkpoints, interrupts and tracing, less well. Rejected.

**The checkpoint store is D1 (chosen)** rather than Durable Object storage:
- one database for every project and item, which the web app can query and Terraform manages, with point-in-time restore;
- the Durable Object stays a thin coordinator.

No maintained D1 saver exists for LangGraph.js; the maintained D1 saver is Python only. So we write our own, extending `BaseCheckpointSaver` and porting the schema and SQL of the official SQLite saver. It is tested with the official `@langchain/langgraph-checkpoint-validation` suite.

## Architecture

```
Browser (web app, behind Cloudflare Access)
   │  HTTPS + WebSocket (chat)
   ▼
factory Worker ── serves the web app's static files and the JSON API
   │  ├── /webhooks/linear, /webhooks/github  (signature-checked)
   │  └── routes each event or request to the project's Durable Object
   ▼
ProjectAgent (Durable Object, one per project)
   │  coordinates: live chat sockets, webhook events, alarms; runs the LangGraph.js graphs
   ├── D1: projects, items, events, model calls, chats, LangGraph checkpoints
   ├── Ticket adapters: Linear (GraphQL API), GitHub issues (REST, GitHub App)
   └── Model calls → AI Gateway (`default`) → OpenRouter, keys from Secrets Store
```

- **One Worker** serves the web app, the API and the webhooks (my call: one deploy, one URL, one Access policy).
- **The ProjectAgent Durable Object** serializes everything about one project, so two webhooks for the same ticket can't race, and it keeps chat WebSockets open. It holds no durable data of its own beyond scheduling. All state is in D1.
- **Graphs run inside the Durable Object.** A webhook returns 200 at once, and the graph run continues inside the Durable Object.

## Data model (D1)

Column lists are a starting point; the builder may adjust names and types.

- `projects`:
  - `id`, `name`
  - `source_kind` (`linear` | `github`), `source_ref` (Linear team or project ID, or `owner/repo`)
  - `repo` (`owner/repo`), `status` (`active` | `paused`)
  - `spec_md`, `context_md`
  - `policy_md`: the security rules and policies the high-risk readiness check enforces
  - `settings_json`: models per step, trace on or off, log payloads on or off
  - `created_at`, `updated_at`
- `items`:
  - `id`, `project_id`
  - `source_kind`, `external_id`, `external_key` (`LIN-123`, `#42`), `external_url`, `title`
  - `state`, `path` (`quick` | `full` | `high_risk`), `path_reasons_json`
  - `open_questions_json`, `thread_id`
  - `cost_usd`, `input_tokens`, `output_tokens`, `cache_read_tokens`
  - `created_at`, `updated_at`
  - a unique key on (`project_id`, `source_kind`, `external_id`)
- `item_events`: `id`, `item_id`, `at`, `kind`, `detail_json`. An append-only history: entered the queue, triaged, checked, asked, answered, ready, dropped, plus every comment Phil posted, with its external ID.
- `model_calls`: `id`, `item_id` or `chat_id`, `step`, `model`, input, output and cache tokens, `cost_usd`, `gateway_log_id`, `at`.
- `chats`: `id`, `project_id`, `title`, `item_id` (once filed), `state`, `created_at`. The messages live in the chat's graph state.
- `checkpoints`, `checkpoint_writes`: the LangGraph saver's tables, ported from the official SQLite saver.

**Item states:**
- `triaging` → `checking` → `ready`, or `checking` → `waiting` (questions posted) → `checking` again on a reply.
- `dropped` when the ticket is closed or the label is removed. That applies to `ready` items too.
- A ticket that is reopened while it still has the label, or a dropped ticket that gets the label again, **revives the same item** (my call). The unique key on project, source and external ID keeps one item per ticket, and the item starts at `checking` again.
- Phase 2 continues from `ready`.

**Routing webhooks to a project (my call):**
- An event's ticket source is matched against `projects.source_ref`: the Linear team or Linear project, or `owner/repo`.
- No two projects may cover the same source, or a Linear project inside a team another project covers. The project form enforces this.
- Events for sources no project covers are logged to `item_events` with no item, or to the Worker log, and ignored.

**Paused projects (my call):**
- A paused project's new triggers are logged but don't run. Items already `waiting` stay `waiting`.
- When the project is made active again, every item with a reply received during the pause is re-checked.

**What wakes a waiting item, and coalescing (my call):**
- Only comments and description edits by people count. Bots are excluded (GitHub users of type `Bot`, and Linear bot or app actors), and Phil's own comments and edits always are.
- Events for one item are coalesced: the ProjectAgent waits about 2 minutes after the last one (a Durable Object alarm), then runs one pass. So three quick comments produce one check and at most one comment from Phil.
- Each webhook delivery ID is recorded, so a redelivered event is ignored.

## The intake graph (one thread per item)

The thread ID is `item:<id>`. Its nodes:
1. **load_ticket:** fetch the title, body, labels and comments (Phil's own included) through the adapter.
2. **triage:** a structured call that returns `path` and `reasons`. It reruns on every pass, since new details can change the risk. Signals for high-risk include touching auth, payments, personal data, migrations, infrastructure or permissions, and wide changes across many areas.
3. **readiness:** a structured call that returns `ready`, `questions` (at most 3, most important first) and `missing`.
   - Inputs: the ticket, the project's `spec_md` and `context_md`, and, for high-risk, `policy_md`.
   - High-risk also requires that the security rules for this change are stated or clearly covered by `policy_md`.
4. **When not ready:**
   - **ask:** post one comment with the questions, and set the state to `waiting`.
   - Then `interrupt()`: the thread pauses, checkpointed in D1.
   - **Resume:** a new comment on the ticket from someone other than Phil, an edit to the description, or a `@phil` re-check request resumes the thread at `load_ticket`.
5. **When ready, queue:** post a short comment (path and a one-line summary of what Phil will build) and set the state to `ready`. The graph ends.

**Comment style:** short, specific, and in the ticket's own terms. A held ticket reads "I can't start this yet. I need: …" with the numbered questions. A ready one reads "Queued (full path): …". One comment per pass, never a stream of them.

## The chat graph (one thread per chat)

The thread ID is `chat:<id>`. Chat is opened from a project's page, so it is scoped to that project (my call). Its nodes:
1. **converse:** a port of Phil's `converse` and `intake` behaviour. It asks what would change the work, at most a few questions per turn. An `interrupt()` after each reply waits for your next message.
2. **When the goal is settled, find_ticket:** the candidates are the system's text-search results plus the 20 most recently updated open tickets (my call). A structured call judges whether any is the same work.
3. **confirm:** Phil shows the match in chat and you confirm it with one tap, or reject it. With no match, it shows the ticket it would file. You're present, so confirming is cheap, and it guards against commenting on the wrong ticket (my call).
4. **file_or_comment:**
   - **No match:** create the ticket with the agreed goal, acceptance criteria, constraints and non-goals, and add the `phil` label.
   - **A match:** comment on it with what was agreed, and add the label.
5. **hand off:** create or find the item and start its intake graph. The chat already settled the questions, so readiness usually passes at once.

## Project context

The readiness check and chat need the project's spec, context, and security and policy rules.

**Where it ultimately comes from (decided, mostly later):**
- **The code repository is the source of truth where it defines something:** skills, rules, security, architecture, technology and design conventions (for example `AGENTS.md`, `CLAUDE.md`, `.claude/skills/`, `SECURITY.md`, architecture docs).
- **The ticket system's own documents** come next, such as a Linear team's docs.
- **The web form** fills gaps and holds anything Andrew wants to state directly.

**Phase 1 builds only the web form** (`spec_md`, `context_md`, `policy_md`), typed or pasted by hand and expected to be a few KB.

**The seam for later:** readiness and chat get their context from a single `loadProjectContext(project)` function that returns labelled sections. Later phases add repo and Linear-document sources behind it, in the precedence above, without changing the graphs. Phase 1's version returns the form fields.

## Ticket adapters

One TypeScript interface with two implementations, and room for Trello later:
- `getTicket`, `listComments`, `searchTickets(text, {open})`
- `createTicket({title, body, labels})`, `postComment`, `addLabel`, `removeLabel`
- `parseWebhook(request)`, which returns a normalized event: `mention`, `labeled`, `unlabeled`, `commented`, `edited`, `closed`, `reopened`, each with the actor and ticket reference.

**Linear:**
- GraphQL API and webhooks, with the `Linear-Signature` HMAC checked against a secret.
- Phil acts as an OAuth application with the **app actor**, so its comments show as Phil. Where Linear supports it, Phil can also be mentioned and assigned as an app user.

**GitHub issues:**
- A **GitHub App** with the issues read/write and metadata read permissions, and webhooks checked with `X-Hub-Signature-256`.
- Contents read is also granted now, since phase 2 needs it. Phase 1 doesn't read code.

**Phil's identity (decided):**
- Phil is the primary identity on both systems, as a bot.
- On Linear: an OAuth app named **Phil**, installed with the app actor.
- On GitHub: a GitHub App named **phil**, or the nearest available name such as `phil-factory`, whose bot is `<slug>[bot]`.
- Andrew creates both by hand, following the setup guide.
- The plan's first infrastructure step verifies they exist, and records their IDs (the Linear app user ID and the GitHub App ID and slug) for the loop guard and for mention detection.

**Detecting a mention:**
- A comment whose text contains `@phil` (case-insensitive, word-bounded) counts as a mention, whether or not `@phil` is a real user in that system.
- A mention of the app user or bot also counts.

**Loop guard:**
- Every event authored by Phil's own app or bot identity is ignored.
- Every comment Phil posts is recorded in `item_events`, so a delivered webhook for it is recognized and skipped.

**Replying to a mention:**
- A small structured call classifies the request as `pick_up`, `recheck`, `status` or `other`.
  - `pick_up` and `recheck` run or resume the intake graph.
  - `status` replies with the item's state, path and open questions.
  - `other` gets a one-line reply saying what Phil can do on a ticket in phase 1.

## Models and prompts

- Calls go through AI Gateway to OpenRouter, with structured output through Zod schemas. Models are set per step in `settings_json`.
- Defaults (my call, tunable):
  - **converse:** Claude Sonnet 5.5, for conversation quality
  - **readiness:** Claude Sonnet 5.5. It's the quality gate, and the anti-goal is a guessed requirement.
  - **triage, mention classification, ticket matching:** Claude Haiku 5.5, which is cheap and reliable at structured judgement (measured in PR #73)
- **Prompts are ported from Phil:** `converse` and `intake` for chat, `intake`'s open-questions rule for readiness, and the tool-less evidence rule from PR #73.
  - These agents have no tools, so their self-checks cite the ticket, never a command.
  - Stable system prompts come first, so prompt caching applies; Claude Haiku 5.5 and Sonnet 5.5 cache from 512 tokens.
- **Usage is read from each response** and written to `model_calls` and the item's totals.
  - **Cost (my call):** use OpenRouter's reported cost (`usage.cost`) when the response carries it; otherwise use a price table in code, kept per model ID.
  - Cache reads and writes are priced at their own rates.
- **Chat replies stream** to the page as they're generated (my call). Usage is read from the stream's final chunk. Triage, readiness, matching and mention classification don't stream.
- **Each step has a model-call cap**, so a confused loop can't spend without limit. Budgets proper come in phase 2.

## Web app

React with TypeScript on Vite, served by the factory Worker and protected by **Cloudflare Access** (one allowed email, declared in Terraform). The component library is the builder's choice, from an established React library, per the brief.

Pages:
- **Projects:** a list, plus a form to add or edit a project (source, repo, spec, context, policy, status, and model settings).
- **Queue for a project:** each item with its ticket key and link, title, state, path, the open questions when waiting, cost, and last activity. It refreshes live while open.
- **Item detail:** the `item_events` history, the questions and answers, and the per-step cost.
- **Chat:** a panel on the project's page with the conversation, the confirm card when a match is found, and a link to the ticket once it's filed.
  - When the page reconnects, its history is rebuilt from the chat thread's checkpoint (my call).
  - Requests to the Worker are checked against the Access token as well as at the edge.

## Infrastructure (Terraform)

Terraform declares:
- the D1 database
- the Secrets Store secrets, with values supplied by the operator outside Terraform where the provider allows it:
  - OpenRouter key, AI Gateway token
  - Linear OAuth client secret and webhook secret
  - GitHub App private key and webhook secret
- the AI Gateway `default`, with authentication on and log-payload settings
- the Access application and its policy
- the Worker's custom domain or route

**The Worker's code is deployed with wrangler.** It's configured from Terraform's outputs: the D1 ID, the Secrets Store ID and the gateway ID. That's my call, since Terraform is weak at bundling Worker code. Migrations for D1 ship with the Worker and run with `wrangler d1 migrations apply`.

**Creating the GitHub App and the Linear OAuth app is manual,** since there's no reliable Terraform path for either. It's documented step by step in `factory/infra/README.md`, and their IDs go in as Terraform variables.

**What "done" means for the infrastructure (my call):**
- The build verifies Terraform with `terraform validate` and `terraform plan`.
- Applying it to the account is a documented step that Andrew runs.
- Resources that already exist from the spikes are imported with `terraform import`, not recreated: the AI Gateway `default` and the Secrets Store `default_secrets_store` (one store per account during the beta).

## Repository layout

- `factory/worker/`: the Worker, the ProjectAgent Durable Object, graphs, adapters, the D1 saver and migrations.
- `factory/web/`: the React app.
- `factory/infra/`: Terraform and the setup guide.
- `factory/package.json`: npm workspaces for `worker` and `web`.

The CLI package (`src/phil`) is untouched. `spikes/cf-factory` stays as reference and is not imported.

## Testing

- **Unit and integration:** Vitest with `@cloudflare/vitest-pool-workers`, running against local D1 and Durable Objects.
- **Checkpointer:** the official `@langchain/langgraph-checkpoint-validation` suite against the D1 saver, plus an interrupt and resume test across a fresh Durable Object instance.
- **Adapters:** recorded webhook payloads and API responses for Linear and GitHub, including checks that a bad signature is rejected and that Phil's own events are ignored.
- **Graphs:** a fake model returns scripted structured outputs, covering every path: ready at once, waiting then answered, high-risk asking about policy, a chat matching an existing ticket, and a chat filing a new one.
- **Judgement eval:** a fixture set of about 15 real-looking tickets, covering clear, vague, contradictory, missing designs and high-risk without policy, each with its expected outcome. It runs against real models on demand only, never in CI. It's the seed of eval mode (phase 5).
- **First task of the plan:** a smoke test that LangGraph.js, the D1 saver and Zod structured output run inside a Durable Object within Workers' limits, measuring bundle size and cold start.

## What's left to the builder

- The React component library and visual design, within "established library, not from scratch".
- Exact table columns and indexes, and API route shapes.
- Prompt wording, within the rules above.
- Whether the live queue view uses WebSocket or polling.
- The exact coalescing delay (about 2 minutes) and the per-step model-call caps.

## Calls made in this design (for review)

Settled by me, not by Andrew, and open to correction:
- One Worker for the web app, API and webhooks.
- Chat is scoped to a project.
- Confirming a ticket match is a one-tap step in chat.
- Default models per step.
- Wrangler deploys the code and Terraform declares the resources.
- How webhooks route to a project, what pausing does, how tickets revive, and that only people's replies wake an item, coalesced over about 2 minutes.
- How ticket matches are chosen.
- How cost is computed.
- Chat replies stream.
- How done is defined for Terraform.
