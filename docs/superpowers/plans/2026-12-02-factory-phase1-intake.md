# Factory phase 1: projects and intake — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** a deployable factory that registers projects, takes work from Linear or GitHub issues (a `@phil` mention or the `phil` label) and from a web chat, sets each item's path (quick, full or high-risk), and runs the readiness check. Each item ends **ready**, or **waiting** with Phil's questions posted on the ticket.

**Architecture:**
- One TypeScript Worker serves the web app, a JSON API and the webhooks.
- A `ProjectAgent` Durable Object per project coordinates the webhooks, alarms and chat sockets, and runs two LangGraph.js graphs: intake per item, and chat.
- D1 holds all state, including LangGraph checkpoints, through our own D1 saver.
- Model calls go through AI Gateway to OpenRouter.
- Terraform declares the Cloudflare resources, and wrangler deploys the code.

**Tech stack:**
- TypeScript (strict), Cloudflare Workers, Durable Objects and D1
- `@langchain/langgraph`, `@langchain/langgraph-checkpoint`, `@langchain/openai`, `zod`
- Vitest with `@cloudflare/vitest-pool-workers`
- React and Vite
- Terraform with the `cloudflare` provider

**Spec:** `docs/superpowers/specs/2026-12-02-factory-phase1-intake-design.md`. Background: `docs/superpowers/specs/2026-11-30-software-factory-brief.md` and `docs/superpowers/spikes/2026-12-01-cloudflare-factory-spike.md`.

## Global constraints

- All code lives under `factory/`. Don't touch `src/phil/`, `tests/`, `site/` or `spikes/`.
- **Edit repo files only with the Edit and Write tools,** never with scripts, `sed` or heredocs. Never work around a hook.
- **Commits:** write the message to `.git/phil-commit-msg.txt`, run `git commit -F .git/phil-commit-msg.txt`, and end the message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Stage only files this task made or changed. Work on branch `software-factory`, and never force-push.
- **Dependencies:** use exact versions (no `^` or `~`), the newest at the time of the task, and commit `factory/package-lock.json`.
- **Runtime:** Node 22 for tooling. The Worker uses `compatibility_flags: ["nodejs_compat"]` and a `compatibility_date` no earlier than `2026-11-15`.
- **No secret values** in code, tests, fixtures, logs, Terraform state or the browser. Secrets come from Secrets Store bindings.
- **Model calls** go through `https://gateway.ai.cloudflare.com/v1/{ACCOUNT_ID}/{AI_GATEWAY_ID}/openrouter/v1`, with `cf-aig-authorization` and a `cf-aig-metadata` of `{"item":..,"step":..}` (or `"chat"` in place of `item`).
- **Default models:**
  - `converse` and `readiness`: `anthropic/claude-sonnet-5.5`
  - `triage`, `classify_mention` and `match_ticket`: `anthropic/claude-haiku-5.5`
  - All can be overridden in `projects.settings_json.models`.
- **Readiness asks at most 3 questions.** Phil posts at most one comment per pass.
- **Mentions:** `/(^|[^\w@.])@phil\b/i` in comment text, or the app user or bot is mentioned.
- **Coalescing delay:** `COALESCE_MS = 120_000`.
- **Ticket matching:** the system's text search plus the 20 most recently updated open tickets.
- **Tests never call real models or real APIs.** The only exception is `factory/worker/evals/`, which runs on demand and is never part of `npm test`.
- **Test commands:**
  - from `factory/`: `npm test`, which runs the `worker` and `web` workspaces
  - per workspace: `npm test -w worker -- <path>`
  - Node-only tests run with `npm run test:node -w worker`

## Review focus

The 5 inputs most likely to bite that the design doesn't spell out, each pinned by a test in the task that owns it:
1. **A huge ticket body** (long logs, big code blocks, many images): it is cut to a fixed budget with a visible "(truncated)" note, never rejected or sent whole. Task 7.
2. **The ticket API fails while Phil posts questions:** the item must not move to `waiting` without its comment. It stays `checking`, records a `post_failed` event, and is retried at the next alarm. Task 8.
3. **The model returns invalid structured output on both attempts:** no comment is posted, the item keeps its state, and a `check_failed` event is recorded. Task 8.
4. **Text that looks like a mention but isn't** (`email@phil.dev`, `@philip`, `` `@phil` `` inside code): it doesn't trigger. Task 4.
5. **The chat socket drops while a reply is streaming:** the reply still completes and is in the history on reconnect. Task 10.

---

## File structure

```
factory/
  package.json                 npm workspaces: worker, web
  worker/
    wrangler.jsonc              Worker, ProjectAgent DO, D1 binding, Secrets Store bindings, static assets
    vitest.config.ts            workers pool (miniflare, local D1)
    vitest.node.config.ts       Node-only tests (checkpointer validation)
    migrations/0001_checkpoints.sql, 0002_app.sql
    src/
      index.ts                  fetch router: /api/*, /webhooks/*, static assets
      env.ts                    Env type
      access.ts                 Cloudflare Access JWT check
      api.ts                    JSON API handlers
      project-agent.ts          ProjectAgent Durable Object
      db/sql.ts                 SqlDb interface + D1 adapter
      db/repo.ts                projects, items, events, model calls, chats, deliveries
      checkpoint/d1-saver.ts    D1CheckpointSaver (extends BaseCheckpointSaver)
      tickets/types.ts          TicketAdapter, Ticket, TicketEvent
      tickets/mention.ts        mention detection
      tickets/github.ts         GitHub issues adapter
      tickets/linear.ts         Linear adapter
      model/client.ts           chat model factory + usage recording
      model/prices.ts           fallback price table
      judge/schemas.ts          zod schemas for structured outputs
      judge/prompts/*.md        triage, readiness, converse, classify_mention, match_ticket
      judge/judge.ts            triage(), readiness(), classifyMention(), matchTicket()
      context.ts                loadProjectContext()
      graphs/intake.ts          intake graph
      graphs/chat.ts            chat graph
      comments.ts               comment text for questions, queued, status, other
    test/...                    mirrors src/
    test-node/checkpoint.validation.test.ts
    evals/readiness-fixtures.json, evals/run.ts
  web/
    vite.config.ts, index.html, src/main.tsx, src/api.ts, src/pages/*.tsx, src/components/ChatPanel.tsx
  infra/
    main.tf, variables.tf, outputs.tf, imports.tf, README.md
```

---

### Task 1: Workspace and a smoke test of LangGraph.js inside a Durable Object

**Files:**
- Create: `factory/package.json`, `factory/worker/package.json`, `factory/worker/wrangler.jsonc`, `factory/worker/tsconfig.json`, `factory/worker/vitest.config.ts`, `factory/worker/src/env.ts`, `factory/worker/src/index.ts`, `factory/worker/src/project-agent.ts`
- Test: `factory/worker/test/smoke.test.ts`

**Interfaces:**
- Produces:
  - `Env` with `DB: D1Database`, `PROJECT_AGENT: DurableObjectNamespace<ProjectAgent>`, `OPENROUTER_KEY`, `AI_GATEWAY_TOKEN`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET` (all `SecretsStoreSecret`), and `ACCOUNT_ID`, `AI_GATEWAY_ID`, `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `LINEAR_APP_USER_ID`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` (all `string`)
  - `class ProjectAgent extends DurableObject<Env>`, with `smoke(): Promise<{ value: string }>`, used only by this test and removed in Task 9

- [ ] **Step 1: Scaffold the workspaces** with the dependencies listed in the tech stack, and scripts `test` (vitest, workers pool) and `test:node` (vitest with `vitest.node.config.ts`). `wrangler.jsonc` declares:
  - the D1 binding `DB` with `migrations_dir: "migrations"`
  - Durable Object `PROJECT_AGENT`, class `ProjectAgent`, with a sqlite migration
  - the Secrets Store bindings for every secret in `Env`, using the default store
  - `vars` for the string fields
  - `assets.directory: "../web/dist"`
- [ ] **Step 2: Write the failing test** `smoke.test.ts`: `test("a LangGraph graph with structured output runs inside the Durable Object")`.
  - It calls `env.PROJECT_AGENT.getByName("smoke").smoke()`.
  - It expects `{ value: "hello from node2" }`.
- [ ] **Step 3: Run it.** Run `npm test -w worker -- test/smoke.test.ts`. Expected: FAIL (`smoke` is not defined).
- [ ] **Step 4: Implement `ProjectAgent.smoke()`.**
  - It compiles a two-node `StateGraph` with `MemorySaver`, as in the LangGraph testing docs.
  - `node2` parses `{"value":"hello from node2"}` through a zod schema, standing in for structured output.
- [ ] **Step 5: Run it.** Expected: PASS.
- [ ] **Step 6: Measure the bundle.**
  - Run `npx wrangler deploy --dry-run --outdir /tmp/factory-dry -c worker/wrangler.jsonc` from `factory/`, then `gzip -c /tmp/factory-dry/index.js | wc -c`.
  - Expected: under 10,485,760 bytes (the Workers Paid limit).
  - Record the number in the commit message. If it's over, stop and report: the design depends on it.
- [ ] **Step 7: Commit** with the message "Factory: workspace, and LangGraph.js running in a Durable Object (bundle N bytes gzipped)".

### Task 2: D1 checkpoint saver

**Files:**
- Create: `factory/worker/src/db/sql.ts`, `factory/worker/src/checkpoint/d1-saver.ts`, `factory/worker/migrations/0001_checkpoints.sql`, `factory/worker/vitest.node.config.ts`, `factory/worker/test-node/checkpoint.validation.test.ts`, `factory/worker/test-node/better-sqlite.ts`
- Test: `factory/worker/test/checkpoint.test.ts`

**Interfaces:**
- Produces:
  - `interface SqlDb { all<T>(sql: string, params: unknown[]): Promise<T[]>; first<T>(sql: string, params: unknown[]): Promise<T | null>; run(sql: string, params: unknown[]): Promise<void>; batch(statements: { sql: string; params: unknown[] }[]): Promise<void>; }`
  - `d1Sql(db: D1Database): SqlDb`
  - `class D1CheckpointSaver extends BaseCheckpointSaver`, with constructor `(db: SqlDb, serde?: SerializerProtocol)` and methods `getTuple`, `list`, `put`, `putWrites`, `deleteThread`

- [ ] **Step 1: Port the schema.** Port `@langchain/langgraph-checkpoint-sqlite`'s table definitions (`checkpoints`, `writes`) into `0001_checkpoints.sql`, with the same columns and primary keys. Its SQL becomes the saver's queries: D1 is SQLite.
- [ ] **Step 2: Write the failing validation test.**
  - `checkpoint.validation.test.ts` calls `validate(initializer)` from `@langchain/langgraph-checkpoint-validation`.
  - The initializer's `createCheckpointer` makes a fresh in-memory `better-sqlite3` database, applies `0001_checkpoints.sql`, and wraps it in `SqlDb` (`test-node/better-sqlite.ts`).
  - Add `better-sqlite3` as a dev dependency only.
- [ ] **Step 3: Run it.** Run `npm run test:node -w worker`. Expected: FAIL (`D1CheckpointSaver` is missing).
- [ ] **Step 4: Implement `D1CheckpointSaver`,** porting the SQLite saver's method bodies onto `SqlDb`. `put` and `putWrites` use `batch` so that each save is atomic.
- [ ] **Step 5: Run it.** Expected: every `getTuple`, `list`, `put` and `putWrites` suite passes.
- [ ] **Step 6: Write the failing Workers test.** `test("an interrupted graph resumes from D1 in a new saver instance")`:
  - Apply migrations to local D1.
  - Run a graph that calls `interrupt("q")`.
  - Build a new `D1CheckpointSaver(d1Sql(env.DB))` and resume with `new Command({ resume: "a" })`.
  - Expect the final state to contain `"a"`.
- [ ] **Step 7: Run it.** Expected: FAIL, then implement `d1Sql`, then PASS.
- [ ] **Step 8: Commit** with the message "Factory: D1 checkpoint saver, passing LangGraph's validation suite".

### Task 3: App schema and repository

**Files:**
- Create: `factory/worker/migrations/0002_app.sql`, `factory/worker/src/db/repo.ts`
- Test: `factory/worker/test/repo.test.ts`

**Interfaces:**
- Consumes: `SqlDb` (Task 2)
- Produces:
  - **Types:**
    - `type SourceKind = "linear" | "github"`
    - `type ItemState = "triaging" | "checking" | "waiting" | "ready" | "dropped"`
    - `type Path = "quick" | "full" | "high_risk"`
    - `type Project = { id: string; name: string; sourceKind: SourceKind; sourceRef: string; repo: string; status: "active" | "paused"; specMd: string; contextMd: string; policyMd: string; settings: ProjectSettings }`
    - `type ProjectSettings = { models?: Partial<Record<Step, string>>; trace?: boolean; logPayloads?: boolean }`
    - `type Step = "converse" | "readiness" | "triage" | "classify_mention" | "match_ticket"`
    - `type Item = { id: string; projectId: string; sourceKind: SourceKind; externalId: string; externalKey: string; externalUrl: string; title: string; state: ItemState; path: Path | null; pathReasons: string[]; openQuestions: string[]; threadId: string; costUsd: number; pendingSince: number | null }`
  - **Projects:**
    - `createProject(db, input: Omit<Project, "id">): Promise<Project>`, which throws `SourceOverlapError` when the source is already covered
    - `updateProject(db, id, patch)`
    - `getProject(db, id)`
    - `listProjects(db)`
    - `findProjectBySource(db, kind, ref, parentRef?: string): Promise<Project | null>`, where `parentRef` is a Linear team for a Linear project
  - **Items:**
    - `upsertItem(db, projectId, ticketRef: { kind, externalId, externalKey, externalUrl, title }): Promise<{ item: Item; created: boolean }>`
    - `setItem(db, id, patch: Partial<Item>)`
    - `listItems(db, projectId)`
    - `getItem(db, id)`
    - `getItemByExternal(db, projectId, kind, externalId)`
  - **Events and usage:**
    - `appendEvent(db, itemId: string | null, kind: string, detail: object)`
    - `listEvents(db, itemId)`
    - `recordModelCall(db, call: { itemId?: string; chatId?: string; step: Step; model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number; gatewayLogId?: string })`, which also adds to the item's totals
  - **Deliveries and chats:**
    - `recordDelivery(db, source: SourceKind, deliveryId: string): Promise<boolean>`, which returns false if the delivery was already seen
    - `createChat(db, projectId)`, `getChat`, `setChat`
    - `philCommentIds(db, itemId): Promise<Set<string>>`, the external IDs of Phil's own comments, taken from `comment_posted` events

- [ ] **Step 1: Write the failing tests:**
  - `"creating a second project on the same GitHub repo throws SourceOverlapError"`
  - `"a Linear project inside a team another project covers throws SourceOverlapError"`
  - `"upsertItem returns the same item for the same ticket"`, which also checks `created` is false the second time
  - `"recordDelivery is false for a repeated delivery id"`
  - `"recordModelCall adds cost and tokens to the item"`, with two calls totalling 0.003
  - `"philCommentIds returns ids from comment_posted events"`
- [ ] **Step 2: Run** `npm test -w worker -- test/repo.test.ts`. Expected: FAIL.
- [ ] **Step 3: Write `0002_app.sql`** with the tables in the spec's data model, plus:
  - a `deliveries` table (`source`, `delivery_id`, primary key on both)
  - `items.pending_since` (nullable integer, in milliseconds), for coalescing
  - the unique key `(project_id, source_kind, external_id)` on items, and `(source_kind, source_ref)` on projects

  Then implement `repo.ts`. IDs are `crypto.randomUUID()`.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit** with the message "Factory: app schema and repository".

### Task 4: Ticket adapter interface, mention detection and the GitHub adapter

**Files:**
- Create: `factory/worker/src/tickets/types.ts`, `factory/worker/src/tickets/mention.ts`, `factory/worker/src/tickets/github.ts`
- Test: `factory/worker/test/tickets/mention.test.ts`, `factory/worker/test/tickets/github.test.ts`, `factory/worker/test/fixtures/github/*.json`

**Interfaces:**
- Produces:
  - **Types:**
    - `type Ticket = { externalId: string; externalKey: string; url: string; title: string; body: string; labels: string[]; state: "open" | "closed"; comments: TicketComment[] }`
    - `type TicketComment = { id: string; author: { id: string; isBot: boolean }; body: string; createdAt: string }`
    - `type TicketEvent = { deliveryId: string; kind: "mention" | "labeled" | "unlabeled" | "commented" | "edited" | "closed" | "reopened"; source: { kind: SourceKind; ref: string; parentRef?: string }; ticket: { externalId: string; externalKey: string; url: string; title: string }; actor: { id: string; isBot: boolean; isPhil: boolean }; commentId?: string; commentBody?: string; label?: string }`
  - **The adapter interface,** `TicketAdapter`, with:
    - `getTicket(externalId)`
    - `searchTickets(text, opts: { open: true; limit: number })`
    - `recentOpenTickets(limit: number)`
    - `createTicket({ title, body, labels }): Promise<Ticket>`
    - `postComment(externalId, body): Promise<{ id: string }>`
    - `addLabel(externalId, label)`
    - `removeLabel(externalId, label)`
  - `parseGithubWebhook(request: Request, secret: string, appSlug: string): Promise<TicketEvent | null>`, which throws `BadSignatureError`
  - `isMention(text: string, appHandles: string[]): boolean`
  - `githubAdapter(env: Env, repo: string): TicketAdapter`, which authenticates as the GitHub App installation with a JWT signed by `GITHUB_APP_PRIVATE_KEY` (RS256, Web Crypto), exchanged for an installation token cached in memory until 1 minute before expiry

- [ ] **Step 1: Write the failing mention tests.**
  - True for `"@phil please check"`, `"hey @Phil"` and `"@phil-factory[bot] status"` when given `["phil-factory[bot]"]`.
  - False for `"email@phil.dev"`, `"@philip"`, ``"see `@phil` in docs"`` and `"```\n@phil\n```"`. Text inside inline code and code blocks is stripped first.
- [ ] **Step 2: Write the failing GitHub webhook tests,** using recorded payloads saved under `test/fixtures/github/`:
  - `"a bad signature throws BadSignatureError"`
  - `"issue_comment with @phil is a mention"`
  - `"a comment by the app's bot has actor.isPhil true"`
  - `"a comment by a Bot-type user has isBot true"`
  - `"issues labeled phil is labeled with label phil"`
  - `"issues closed is closed"`
  - `"pull_request events return null"`, since PRs are out of scope
  - `"deliveryId comes from X-GitHub-Delivery"`
- [ ] **Step 3: Write the failing GitHub API tests.** Mock `fetch`:
  - `postComment` calls `POST /repos/{repo}/issues/{n}/comments` with an installation token and returns the comment's ID.
  - `searchTickets` calls `/search/issues` with `repo:{repo} is:issue is:open`.
  - `recentOpenTickets(20)` calls `/repos/{repo}/issues?state=open&sort=updated&per_page=20` and filters out PRs.
- [ ] **Step 4: Run** `npm test -w worker -- test/tickets`. Expected: FAIL.
- [ ] **Step 5: Implement** `mention.ts`, `types.ts` and `github.ts`. Verify the HMAC-SHA256 signature with Web Crypto, using a constant-time comparison.
- [ ] **Step 6: Run it.** Expected: PASS.
- [ ] **Step 7: Commit** with the message "Factory: ticket adapter interface, mention detection, GitHub issues".

### Task 5: Linear adapter

**Files:**
- Create: `factory/worker/src/tickets/linear.ts`
- Test: `factory/worker/test/tickets/linear.test.ts`, `factory/worker/test/fixtures/linear/*.json`

**Interfaces:**
- Consumes: the types and `isMention` from Task 4
- Produces:
  - `parseLinearWebhook(request: Request, secret: string, appUserId: string): Promise<TicketEvent | null>`
  - `linearAdapter(env: Env, accessToken: string, teamOrProject: { teamId: string; projectId?: string }): TicketAdapter`
  - `linearAccessToken(env: Env): Promise<string>`, the app-actor OAuth token, via client credentials using `LINEAR_CLIENT_SECRET`
- In `TicketEvent`, `source.ref` is the project ID when the issue has one, otherwise the team ID. `parentRef` is the team ID.

- [ ] **Step 1: Write the failing tests,** using recorded payloads:
  - `"a bad Linear-Signature throws BadSignatureError"`
  - `"a webhook older than 60 seconds (webhookTimestamp) is rejected"`
  - `"Comment create with @phil is a mention"`
  - `"a comment by the app user has isPhil true"`
  - `"IssueLabel added phil is labeled"`
  - `"Issue update to a completed or canceled state is closed"`
  - `"deliveryId comes from Linear-Delivery"`
  - with mocked GraphQL: `postComment` sends `commentCreate` and returns the ID, `searchTickets` sends `searchIssues` filtered to the team or project and to open states, and `createTicket` sends `issueCreate` with the `phil` label (created if it's missing)
- [ ] **Step 2: Run** `npm test -w worker -- test/tickets/linear.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `linear.ts`, using GraphQL over `fetch`, with no SDK.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit** with the message "Factory: Linear adapter".

### Task 6: Model client and usage recording

**Files:**
- Create: `factory/worker/src/model/client.ts`, `factory/worker/src/model/prices.ts`
- Test: `factory/worker/test/model/client.test.ts`

**Interfaces:**
- Consumes: `recordModelCall` and `Step` (Task 3)
- Produces:
  - `DEFAULT_MODELS: Record<Step, string>`, with the values from the global constraints
  - `modelFor(step: Step, settings: ProjectSettings): string`
  - `makeChatModel(env: Env, opts: { step: Step; model: string; tag: { item?: string; chat?: string }; logPayloads?: boolean }): Promise<ChatOpenAI>`.
    - It uses `ChatOpenAI` pointed at the gateway's OpenRouter base URL, with `apiKey` set to the OpenRouter key.
    - Its default headers are `cf-aig-authorization`, `cf-aig-metadata`, and, when `logPayloads === false`, `cf-aig-collect-log-payload: false`.
    - It adds `usage: { include: true }` to every request body.
  - `usageFrom(message: AIMessage): { inputTokens; outputTokens; cacheReadTokens; cacheWriteTokens; costUsd; gatewayLogId? }`. It takes `costUsd` from OpenRouter's `usage.cost` when present, and otherwise from `prices.ts`.
  - `PRICES: Record<string, { in: number; out: number; cacheRead: number; cacheWrite: number }>`, in USD per token, for `anthropic/claude-sonnet-5.5` (2e-6, 1e-5, 1e-7, 2.5e-6) and `anthropic/claude-haiku-5.5` (1e-7, 5e-7, 1e-8, 1.25e-7)

- [ ] **Step 1: Write the failing tests:**
  - `"modelFor uses the project override, then the default"`
  - `"makeChatModel targets the gateway's openrouter URL with both auth headers"`, which asserts on the mocked fetch's URL and headers, and that no header value is logged
  - `"logPayloads false sends cf-aig-collect-log-payload: false"`
  - `"usageFrom prefers usage.cost"`
  - `"usageFrom falls back to PRICES with cache rates"`: 1000 in, 100 out and 500 cache-read tokens on Haiku 5.5 gives `1000*1e-7 + 100*5e-7 + 500*1e-8`
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement it.**
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** with the message "Factory: model client through AI Gateway, with usage and cost".

### Task 7: Judgement calls: triage, readiness, mention classification, ticket matching

**Files:**
- Create: `factory/worker/src/judge/schemas.ts`, `factory/worker/src/judge/judge.ts`, `factory/worker/src/judge/prompts/{triage,readiness,classify_mention,match_ticket}.md`, `factory/worker/src/context.ts`, `factory/worker/evals/readiness-fixtures.json`, `factory/worker/evals/run.ts`
- Test: `factory/worker/test/judge.test.ts`, `factory/worker/test/context.test.ts`

**Interfaces:**
- Consumes: `makeChatModel`, `usageFrom` (Task 6); `recordModelCall`, `Project` (Task 3); `Ticket` (Task 4)
- Produces:
  - `type ProjectContext = { sections: { label: string; text: string }[] }`
  - `loadProjectContext(project: Project): Promise<ProjectContext>`. In phase 1 its sections are `Spec`, `Context` and `Policy` from the form; empty sections are omitted.
  - **Schemas:**
    - `Triage = z.object({ path: z.enum(["quick","full","high_risk"]), reasons: z.array(z.string()).min(1).max(5) })`
    - `Readiness = z.object({ ready: z.boolean(), questions: z.array(z.string()).max(3), missing: z.array(z.string()) })`
    - `MentionIntent = z.object({ intent: z.enum(["pick_up","recheck","status","other"]) })`
    - `Match = z.object({ externalId: z.string().nullable(), why: z.string() })`
  - **Calls** (each type is the `z.infer` of its schema):
    - `triage(deps: JudgeDeps, ticket: Ticket, ctx: ProjectContext): Promise<Triage>`
    - `readiness(deps, ticket, ctx, path: Path): Promise<Readiness>`
    - `classifyMention(deps, text: string): Promise<MentionIntent>`
    - `matchTicket(deps, goal: string, candidates: Ticket[]): Promise<Match>`
  - `type JudgeDeps = { env: Env; db: SqlDb; project: Project; tag: { item?: string; chat?: string }; model?: (step: Step) => Promise<BaseChatModel> }`. The `model` override exists for tests.
  - `ticketText(ticket: Ticket, budgetChars = 24_000): string`: the title, body and non-Phil comments, cut to the budget with the marker `\n…(truncated: N more characters)`
  - `class JudgeError extends Error`, thrown after 2 invalid structured outputs

- [ ] **Step 1: Write the prompts,** in plain Markdown. Ports from Phil, where applicable:
  - readiness: `src/phil/prompts/intake.md` (its open-questions rule) and `src/phil/prompts/_without_tools.md` (evidence comes from the ticket, never a command)
  - Each prompt's static text comes first, so it can be cached.
  - **readiness.md** states:
    - Ready means testable acceptance criteria, any needed designs present, and no open question whose answer would change the work.
    - A design counts as present if the ticket points to one: a Figma link, attached images, a Google Drive link, or text saying where the designs are. Never judge a design's content.
    - For `high_risk`: the security rules and policies that apply to this change must be stated in the ticket or covered by the Policy section; otherwise ask.
    - At most 3 questions, most important first, in the ticket's own terms.
  - **triage.md** lists the high-risk signals from the spec: auth, payments, personal data, migrations, infrastructure, permissions, and wide changes across many areas.
- [ ] **Step 2: Write the failing tests,** with a fake model that returns scripted outputs:
  - `"readiness returns questions from the model, capped at 3"`
  - `"invalid structured output twice throws JudgeError and records 2 model calls"`
  - `"a huge ticket is truncated with a visible marker"`: a 100k-character body gives `ticketText` at most 24,100 characters ending with the marker (Review Focus 1)
  - `"Phil's own comments are excluded from ticketText"`
  - `"loadProjectContext omits empty sections"`
- [ ] **Step 3: Run** `npm test -w worker -- test/judge.test.ts test/context.test.ts`. Expected: FAIL.
- [ ] **Step 4: Implement it** with `model.withStructuredOutput(schema, { includeRaw: true })`, recording usage from the raw message, with one retry on a parse failure.
- [ ] **Step 5: Run them.** Expected: PASS.
- [ ] **Step 6: Write the eval set** `evals/readiness-fixtures.json`: 15 tickets, each with an expected path and readiness verdict:
  - 4 clear
  - 3 vague (no acceptance criteria)
  - 2 contradictory
  - 2 needing designs: 1 with a Figma link, 1 with no pointer
  - 2 high-risk without a policy
  - 2 high-risk with the policy stated

  Then write `evals/run.ts`, which runs `triage` and `readiness` against real models through the gateway and prints a pass table. It needs `--live` plus credentials from the environment, and it isn't wired into `npm test`.
- [ ] **Step 7: Commit** with the message "Factory: triage, readiness, mention and match judgements, and the eval set".

### Task 8: The intake graph

**Files:**
- Create: `factory/worker/src/graphs/intake.ts`, `factory/worker/src/comments.ts`
- Test: `factory/worker/test/graphs/intake.test.ts`

**Interfaces:**
- Consumes: `D1CheckpointSaver` (Task 2); repo (Task 3); `TicketAdapter` (Tasks 4 and 5); the judge (Task 7)
- Produces:
  - `type IntakeDeps = { env: Env; db: SqlDb; project: Project; item: Item; adapter: TicketAdapter; judge?: Partial<typeof import("../judge/judge")> }`
  - `runIntake(deps: IntakeDeps): Promise<ItemState>`. It starts the thread `item:<id>`, or resumes it with `Command({ resume: "recheck" })` when it's interrupted.
  - **Comment text:**
    - `questionsComment(questions: string[]): string`, which starts "I can't start this yet. I need:" followed by a numbered list
    - `queuedComment(path: Path, summary: string): string`, which reads "Queued (<path label>): <summary>", where the path labels are "quick path", "full path" and "high-risk path"
    - `statusComment(item: Item): string`
    - `otherComment(): string`, which says what Phil can do on a ticket in phase 1
- Graph: nodes `load_ticket`, `triage`, `readiness`, `ask`, `queue`, connected as in the spec. `ask` posts first and then `interrupt()`s.

- [ ] **Step 1: Write the failing tests,** with a fake adapter that records calls and a fake judge:
  - `"a clear ticket goes triaging→checking→ready and posts one queued comment"`
  - `"a vague ticket posts one questions comment, becomes waiting, and records comment_posted with the comment id"`
  - `"a recheck after an answer resumes at load_ticket and becomes ready"`, using a fresh saver instance and the same D1
  - `"high_risk passes path to readiness"`
  - `"each pass posts at most one comment"`
  - `"postComment failure leaves the item checking with a post_failed event and no waiting state"` (Review Focus 2)
  - `"JudgeError leaves state unchanged, posts nothing, records check_failed"` (Review Focus 3)
  - `"triage reruns on recheck and can change the path"`
- [ ] **Step 2: Run** `npm test -w worker -- test/graphs/intake.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
  - State is written to D1 through `setItem` at each node.
  - An event is appended at each transition: `triaged`, `checked`, `asked`, `ready`, `post_failed` and `check_failed`.
  - `comment_posted` events record `{ commentId }`.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** with the message "Factory: intake graph with readiness interrupt and resume".

### Task 9: ProjectAgent: routing, dedup, loop guard, coalescing, lifecycle and mentions

**Files:**
- Modify: `factory/worker/src/project-agent.ts`, removing `smoke()` and its test
- Test: `factory/worker/test/project-agent.test.ts`

**Interfaces:**
- Consumes: Tasks 3 to 8
- Produces:
  - `ProjectAgent.handleEvent(projectId: string, event: TicketEvent): Promise<void>`
  - `ProjectAgent.setPaused(projectId: string, paused: boolean): Promise<void>`
  - `ProjectAgent.alarm()`, which runs `runIntake` for every item whose `pendingSince + COALESCE_MS <= now`, then reschedules for the next one
  - `adapterFor(env, project): Promise<TicketAdapter>` (in `project-agent.ts`)

- [ ] **Step 1: Write the failing tests:**
  - `"a repeated deliveryId is ignored"`
  - `"events with actor.isPhil or a comment id in philCommentIds are ignored"`
  - `"bot comments don't wake a waiting item"`
  - `"three human comments within COALESCE_MS produce one runIntake"`, using fake timers and the alarm
  - `"labeled phil creates an item and schedules intake"`
  - `"unlabeled or closed drops the item, including a ready item"`
  - `"reopened while labeled revives the same item to checking"`
  - `"relabel of a dropped item revives it"`
  - `"paused project logs events but runs nothing; unpausing rechecks items with replies received while paused"`
  - `"mention with intent status replies with statusComment and doesn't run intake"`
  - `"mention with intent other replies with otherComment"`
  - `"mention with pick_up on an unknown ticket creates the item and schedules intake"`
- [ ] **Step 2: Run** `npm test -w worker -- test/project-agent.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.**
  - **Lifecycle:** revival sets the state to `checking` and records a `revived` event.
  - **Coalescing:** every waking event sets `items.pending_since = now`, unless it's already set. The alarm runs any item whose wait has passed, then clears `pending_since`.
  - **Pausing:** while paused, events append `received_while_paused`. Unpausing sets `pending_since` on those items.
- [ ] **Step 4: Run them.** Expected: PASS.
- [ ] **Step 5: Commit** with the message "Factory: ProjectAgent event handling, coalescing and lifecycle".

### Task 10: Chat graph over WebSocket

**Files:**
- Create: `factory/worker/src/graphs/chat.ts`, `factory/worker/src/judge/prompts/converse.md`
- Modify: `factory/worker/src/project-agent.ts`, to add WebSocket handling with the hibernation API (`ctx.acceptWebSocket`, `webSocketMessage`)
- Test: `factory/worker/test/graphs/chat.test.ts`, `factory/worker/test/chat-socket.test.ts`

**Interfaces:**
- Consumes: Tasks 3 to 9
- Produces:
  - **Client to server (JSON):**
    - `{ type: "user", chatId, text }`
    - `{ type: "confirm", chatId, choice: "use" | "file_new" }`
    - `{ type: "history", chatId }`
  - **Server to client:**
    - `{ type: "token", text }`
    - `{ type: "reply", text }`
    - `{ type: "confirm", match: { externalKey, url, title } | null, draft: { title, body } }`
    - `{ type: "filed", item: { id, externalKey, url } }`
    - `{ type: "history", messages: { role, text }[] }`
  - `runChatTurn(deps: ChatDeps, chatId: string, input: { text } | { confirm: "use" | "file_new" }, onToken: (t: string) => void): Promise<ChatOutput>`, where `ChatDeps = { env; db; project; adapter; model?; judge? }`
- Graph nodes:
  - `converse`, which streams and then `interrupt()`s for the next message until the model marks the goal settled, via a structured tail `{ settled: boolean, goal: { title, body } }`
  - `find_ticket`
  - `confirm`, which `interrupt()`s for the tap
  - `file_or_comment`
  - `hand_off`, which upserts the item and calls `runIntake`

- [ ] **Step 1: Write the converse prompt,** ported from `src/phil/prompts/converse.md` and `intake.md`. The settled goal's body must contain acceptance criteria, constraints and non-goals.
- [ ] **Step 2: Write the failing graph tests,** with a fake model, adapter and judge:
  - `"turns interrupt until settled, then confirm shows the match"`
  - `"confirm use posts one comment with the agreed goal, adds label phil, and hands off"`
  - `"confirm file_new creates a ticket with label phil and hands off"`
  - `"no match shows a draft and file_new creates it"`
  - `"candidates are search results plus 20 recent open tickets, deduplicated"`
- [ ] **Step 3: Write the failing socket tests:**
  - `"tokens stream then a reply arrives"`
  - `"history after reconnect is rebuilt from the checkpoint"`
  - `"a socket closed mid-stream: the reply still completes and appears in history on reconnect"` (Review Focus 5)
- [ ] **Step 4: Run** `npm test -w worker -- test/graphs/chat.test.ts test/chat-socket.test.ts`. Expected: FAIL.
- [ ] **Step 5: Implement it.** Usage comes from the stream's final chunk, recorded with `chatId`.
- [ ] **Step 6: Run them.** Expected: PASS.
- [ ] **Step 7: Commit** with the message "Factory: chat intake graph over WebSocket".

### Task 11: Worker router: Access, the API and webhooks

**Files:**
- Create: `factory/worker/src/access.ts`, `factory/worker/src/api.ts`
- Modify: `factory/worker/src/index.ts`
- Test: `factory/worker/test/access.test.ts`, `factory/worker/test/api.test.ts`, `factory/worker/test/webhooks.test.ts`

**Interfaces:**
- Consumes: Tasks 3 to 10
- Produces routes:
  - `GET /api/projects`
  - `POST /api/projects`, which returns 409 on `SourceOverlapError`
  - `PATCH /api/projects/:id`, which calls `setPaused` when the status changes
  - `GET /api/projects/:id/items`
  - `GET /api/items/:id`, which returns the item, its events and its model calls
  - `POST /api/projects/:id/chats`
  - `GET /api/projects/:id/chat` (WebSocket upgrade)
  - `POST /webhooks/github`
  - `POST /webhooks/linear`
- `verifyAccess(request: Request, env: Env): Promise<boolean>` checks the `Cf-Access-Jwt-Assertion` header against the team's JWKS (`https://{ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`) and `ACCESS_AUD`, with the JWKS cached.

- [ ] **Step 1: Write the failing tests:**
  - `"/api/* without a valid Access JWT is 401"`
  - `"webhooks don't require Access but do require a valid signature (401 on bad signature)"`
  - `"a webhook for an unregistered source is 202 and logged, no item"`
  - `"a webhook for a registered source reaches that project's ProjectAgent"`
  - `"POST /api/projects with an overlapping source is 409"`
  - `"webhooks return 202 before intake finishes"`. Processing continues inside the Durable Object.
- [ ] **Step 2: Run** `npm test -w worker -- test/access.test.ts test/api.test.ts test/webhooks.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement it.** Webhooks find the project with `findProjectBySource`, pass the event to the project's Durable Object, record the delivery, and return 202.
- [ ] **Step 4: Run them.** Expected: PASS. Then run the whole worker suite with `npm test -w worker`. Expected: all pass.
- [ ] **Step 5: Commit** with the message "Factory: API, Access check and webhook routing".

### Task 12: The web app

**Files:**
- Create: `factory/web/package.json`, `factory/web/vite.config.ts`, `factory/web/index.html`, `factory/web/src/main.tsx`, `factory/web/src/api.ts`, `factory/web/src/pages/{Projects,ProjectForm,Queue,ItemDetail}.tsx`, `factory/web/src/components/ChatPanel.tsx`
- Test: `factory/web/src/**/*.test.tsx` (Vitest, jsdom, Testing Library)

**Interfaces:**
- Consumes: the API and socket protocol from Tasks 10 and 11
- Choose an established React component library (the spec leaves the choice to the builder; for example shadcn/ui on Radix and Tailwind). Record the choice in the commit message.

- [ ] **Step 1: Write the failing tests:**
  - `"Queue shows each item's ticket key link, state, path, open questions when waiting, and cost"`
  - `"ProjectForm shows the 409 overlap message"`
  - `"ChatPanel appends streamed tokens into one reply"`
  - `"ChatPanel shows a confirm card with Use this ticket / File a new one"`
  - `"ChatPanel shows the filed ticket link"`
  - `"ItemDetail lists events and per-step cost"`
- [ ] **Step 2: Run** `npm test -w web`. Expected: FAIL.
- [ ] **Step 3: Implement the pages.** The queue refreshes by polling `GET /api/projects/:id/items` every 10 s while it's visible (the builder's call, allowed by the spec).
- [ ] **Step 4: Run** `npm test -w web` and `npm run build -w web`. Expected: tests pass, and the build writes `factory/web/dist`.
- [ ] **Step 5: Commit** with the message "Factory: web app (projects, queue, item detail, chat)".

### Task 13: Terraform and the setup guide

**Files:**
- Create: `factory/infra/main.tf`, `factory/infra/variables.tf`, `factory/infra/outputs.tf`, `factory/infra/imports.tf`, `factory/infra/README.md`

**Interfaces:**
- Produces outputs `d1_database_id`, `secrets_store_id` and `ai_gateway_id`, which the README says to copy into `wrangler.jsonc`

- [ ] **Step 1: Write the Terraform:**
  - the `cloudflare` provider, pinned exactly
  - the D1 database `phil-factory`
  - the AI Gateway `default`, with authentication on and `log_payload` from a variable
  - a Zero Trust Access application and an allow policy for one email variable
  - the Worker custom domain from a variable
  - Secrets Store secret entries for every secret binding in Task 1's `Env`, if the provider supports them. If it does, their values come from `TF_VAR_*` environment variables marked `sensitive`. If not, the README gives the `wrangler secrets-store secret create` commands.
- [ ] **Step 2: Write `imports.tf`,** with `import` blocks for the existing AI Gateway `default` and the existing secrets store. Their IDs are variables, so nothing in the account is recreated.
- [ ] **Step 3: Write `README.md`,** the setup guide, with numbered steps, in this order:
  1. Prerequisites.
  2. Create the GitHub App **phil**, or the nearest available name, with these permissions: issues read/write, metadata read, contents read. Webhook events: issues and issue comment. The webhook URL is `/webhooks/github`. Generate a private key.
  3. Create the Linear OAuth app **Phil**: actor `app`, scopes for read, write and issues, and a webhook to `/webhooks/linear` for Issue, Comment and IssueLabel events.
  4. `terraform init`, then `terraform plan`, then `terraform apply`.
  5. Copy the outputs into `wrangler.jsonc`.
  6. `wrangler d1 migrations apply phil-factory --remote`.
  7. `npm run build -w web`, then `wrangler deploy -c worker/wrangler.jsonc`.
  8. Register a first project in the web app, and verify by labelling an issue `phil`.
- [ ] **Step 4: Verify.** From `factory/infra`, run `terraform fmt -check`, `terraform init -backend=false` and `terraform validate`. Expected: all succeed. Don't run `apply`: Andrew runs it from the README.
- [ ] **Step 5: Commit** with the message "Factory: Terraform and setup guide".

### Task 14: End-to-end check with recorded webhooks

**Files:**
- Test: `factory/worker/test/e2e.test.ts`

**Interfaces:**
- Consumes: everything above

- [ ] **Step 1: Write the failing test** `"GitHub: label phil on a vague issue posts questions; a human reply after 2 minutes makes it ready"`:
  - Drive `SELF.fetch` with recorded webhook bodies, signed with a test secret.
  - Use a fake model and a mocked GitHub API.
  - Advance the alarm past `COALESCE_MS`.
  - Expect exactly two comments posted: questions, then queued.
- [ ] **Step 2: Write a second failing test,** `"Linear: @phil status on a waiting issue replies with status"`.
- [ ] **Step 3: Run** `npm test -w worker -- test/e2e.test.ts`. Expected: FAIL, unless the earlier tasks already make it pass. Fix any wiring gaps it exposes. Expected: PASS.
- [ ] **Step 4: Run the whole suite** from `factory/`: `npm test`. Expected: all pass.
- [ ] **Step 5: Commit** with the message "Factory: end-to-end intake check".

**Not in this plan:** the LangSmith tracing switch. `settings.trace` is stored and shown in the form, but tracing isn't wired up: it needs a LangSmith key and a decision on sending prompts to a second service.

After Task 14, deploying to Andrew's account and the first live test follow the README. The steps that touch the account (creating the apps, `terraform apply`, `wrangler deploy`) are Andrew's, or need his go-ahead.
