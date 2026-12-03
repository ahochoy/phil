# Factory Run to PR Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A ready item is built in a Cloudflare Sandbox by a coding agent (Pi), reviewed by Phil, and ends in an open PR. The item page shows the run live: stages, time running, last activity, a "Needs you" banner, the feed, and a nudge box.

**Architecture:**
- **RunAgent:** a new Durable Object per run. It drives the run as an alarm-stepped state machine, so the ProjectAgent's serial chain is never held for a whole run.
- **CodeSandbox:** a new container-backed Durable Object, holding one repo per run. Its outbound handler (a `WorkerEntrypoint`) allowlists hosts, adds the GitHub token for git, forwards model calls with the real key, and counts their cost against the run's budget.
- **ProjectAgent:** owns the one-build-at-a-time slot per project, and routes ticket events to a running build.
- **The web item page:** polls the item detail every 2 s while a run is active.

**Tech Stack:** Cloudflare Workers, Durable Objects (SQLite storage), Containers via `@cloudflare/sandbox` (the spike's raw `ctx.container` API, version 1.0.3), D1, LangChain `ChatOpenAI` through AI Gateway and OpenRouter, Pi coding agent `@earendil-works/pi-coding-agent@1.7.0`, React + Mantine, vitest with `@cloudflare/vitest-plugin`.

**Spec:** `docs/superpowers/specs/2026-12-03-factory-run-to-pr-design.md`. Background: `docs/superpowers/spikes/2026-12-01-cloudflare-factory-spike.md`; the spike code is in `spikes/cf-factory/` (read-only reference).

## Global Constraints

- **Secrets.** No secret enters a container. GitHub and model tokens are added only by the Worker's outbound handler. The sandbox's Pi gets a per-round token that the handler checks, as in the spike's `grant`/`currentToken`.
- **Outbound allowlist.** Internet is off. The handler allows:
  - `github.com` and `codeload.github.com`, with the installation token added for git;
  - OpenRouter model endpoints (`POST /api/v1/messages`, `POST /api/v1/chat/completions`), only with the current round token;
  - the project's registries.

  Everything else gets 403.
- **Registries.** Host map, exact:
  - `npm`: `registry.npmjs.org`
  - `pypi`: `pypi.org`, `files.pythonhosted.org`
  - `crates`: `crates.io`, `static.crates.io`, `index.crates.io`
  - `go`: `proxy.golang.org`, `sum.golang.org`
  - `rubygems`: `rubygems.org`, `index.rubygems.org`
- **Budget.** The default is `buildBudgetUsd` = 5, set per project. It is counted per run attempt. Phil's plan and review calls and the sandbox's model calls all count. Triage and readiness spend does not count against it. When a call would pass the budget, it is refused, and the run pauses with the question `Budget reached ($5.00). Raise it or stop.` (the number formatted to 2 decimals).
- **Branches.** Phil never merges, never pushes to the default branch, and never force-pushes. It pushes only `phil/<ticket-key lowercased>` or, on retries whose earlier branch was pushed, `phil/<key>-2`, `-3`, and so on.
- **Rounds.** Quick and full paths: up to 2 feedback rounds after the first build round. High-risk: up to 3 rounds, review on the `review_strong` model, the check must pass or be explained in the PR, and the PR opens as a draft.
- **Questions.** During a build, questions only go in the app. On the ticket, Phil posts exactly two comments: `Started building.` and `PR opened: <url>`. The PR body references the ticket as `Ticket: <key> (<url>)` and never uses `Fixes`, `Closes` or `Resolves`.
- **Stuck.** An active run with no feed activity for 300,000 ms (5 min) is flagged `stuck`. This is display only; Phil takes no action.
- **Pi.** A run is judged from Pi's event log (`stopReason`, `errorMessage`), never its exit code.
- **Repo rules** (from the existing project):
  - Edit repo files only with the Edit/Write tools.
  - Commit via `git commit -F .git/phil-commit-msg.txt`, with the message ending in `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Never stage `.playwright-mcp/` or `.superpowers/`.
  - Never run live or bench evals, never deploy, never run wrangler against remote.
- **Tests.** Containers can't run in vitest. Everything that touches the sandbox goes through the `SandboxClient` seam (Task 4), with a fake in tests.

## Review Focus

1. **Pi exits 0 after every model call failed.** The round counts as failed with Pi's `errorMessage`. There is no "success" with an empty diff, and no PR. Test in Task 6.
2. **The repo has no runnable check, or the install fails because a registry isn't allowed.** The run still reaches a PR when there is a diff. The feed and PR description say the check wasn't run and why. On high-risk, the PR body explains it. Test in Task 6.
3. **The sandbox is lost mid-round** (the container restarted and the exit file is missing). The run restores the last snapshot and relaunches the round, and the feed says `Sandbox restarted; resuming round N`. It doesn't hang as "running" forever. Test in Task 7.
4. **The budget runs out during a Pi round.** The handler refuses the call. The run pauses as needs-you (budget) and is not marked failed. Raising the budget resumes it. Test in Task 7.
5. **The ticket is closed or unlabelled mid-build.** The run stops, nothing is pushed, the item is dropped, and the slot frees for the next item. Test in Task 8.

---

### Task 1: Data model: run states, runs, run events, settings

**Files:**
- Create: `factory/worker/migrations/0005_runs.sql`
- Modify: `factory/worker/src/db/repo.ts`
- Modify: `factory/worker/src/api.ts:43` (Settings)
- Modify: `factory/worker/src/model/client.ts` (DEFAULT_MODELS)
- Modify: `factory/web/src/api.ts` (types and STEPS)
- Test: `factory/worker/test/repo.test.ts`, `factory/worker/test/migrations.test.ts`, `factory/worker/test/api.test.ts`

**Interfaces:**
- **Produces, in `repo.ts`:**
  - `ItemState` gains `"building" | "pr_open" | "failed" | "stopped"`.
  - `Item` gains `buildQueuedAt: number | null` and `createdAt: number`. Add both to `ITEM_COLUMNS` and `itemFromRow`.
  - `Step` gains `"plan" | "build" | "review" | "review_strong"`.
  - `ProjectSettings` gains `buildBudgetUsd?: number` and `registries?: Registry[]`, where `type Registry = "npm" | "pypi" | "crates" | "go" | "rubygems"`. Add the helpers `buildBudget(project): number` (default 5) and `registryHosts(project): string[]`, using the exact map from Global Constraints.
  - `type RunStatus = "queued" | "running" | "needs_you" | "held" | "stopped" | "failed" | "pr_open"`. `held` means the project is paused.
  - `type RunStage = "setup" | "plan" | "build" | "review" | "pr"`.
  - ```ts
    type Run = {
      id; itemId; projectId; attempt: number; status: RunStatus; stage: RunStage; round: number;
      branch: string | null; prNumber: number | null; prUrl: string | null; draft: boolean;
      budgetUsd: number; spentUsd: number; question: string | null;
      questionKind: "ask" | "budget" | null; nudges: string[];
      startedAt: number | null; endedAt: number | null; lastActivityAt: number | null;
      stageTimes: Partial<Record<RunStage, { start: number; end?: number }>>;
      outcome: string | null; branchPushed: boolean;
    }
    ```
  - Run functions:
    - `createRun(db, item, { attempt, budgetUsd, branch }): Promise<Run>`
    - `getRun(db, id)`
    - `updateRun(db, id, patch: Partial<Run>)`, with a column whitelist like `setItem`
    - `latestRun(db, itemId)`
    - `activeRun(db, projectId): Promise<Run | null>` (status `running`)
    - `listRuns(db, itemId)`
  - Feed functions:
    - `type RunEvent = { id; runId; itemId; at; kind: string; text: string }`
    - `appendRunEvent(db, run: Pick<Run, "id"|"itemId">, kind, text): Promise<void>`. It also sets `runs.last_activity_at`.
    - `listRunEvents(db, runId, afterId?: number)`
  - Model calls: `recordModelCall` accepts `runId?`. When set, it also adds the cost to `runs.spent_usd` in the same batch. `nextQueuedItem(db, projectId): Promise<Item | null>` returns the oldest item in state `ready` with `build_queued_at` not null, by `build_queued_at`.
- **Produces, in `api.ts` `Settings`:**
  - `buildBudgetUsd: z.number().positive().max(1000).optional()`
  - `registries: z.array(z.enum([...])).max(5).optional()`
- **Produces, in `client.ts` `DEFAULT_MODELS`:** `plan`, `build` and `review` use `anthropic/claude-sonnet-5.5`; `review_strong` uses `anthropic/claude-opus-5.5`.

- [ ] **Step 1: Write the failing tests.**
  - **migrations.test.ts, "0005 keeps items and allows the run states":**
    - Insert an item under 0004.
    - Apply 0005.
    - The item is still there.
    - `setItem(db, id, {state: "pr_open"})` succeeds.
  - **repo.test.ts:**
    - "createRun and appendRunEvent set last activity": `lastActivityAt` equals the event's `at`.
    - "recordModelCall with runId adds to run spend": two calls of $0.10 give `spentUsd` 0.2, and the item cost is 0.2 as well.
    - "nextQueuedItem is oldest queued ready item": it ignores `ready` items with a null `buildQueuedAt` and items in other states.
    - "registryHosts maps npm and pypi": the result equals `["registry.npmjs.org","pypi.org","files.pythonhosted.org"]`.
  - **api.test.ts, "settings accept buildBudgetUsd and registries, reject unknown registry":** a PATCH with `registries:["maven"]` gets 400.
- [ ] **Step 2: Run `cd factory && npm test -w worker -- repo migrations api`.** Expected: these tests FAIL.
- [ ] **Step 3: Implement.**
  - **0005:** rebuild `items` to add `build_queued_at INTEGER` and the new states to the CHECK. Follow the 0004 pattern: create `_new`, insert-select every column, drop, rename, recreate index `items_by_project`.
  - **Tables:** `runs`, with columns matching `Run` (`nudges_json`, `stage_times_json`, `draft` and `branch_pushed` as INTEGER). `run_events`, with `id INTEGER PRIMARY KEY AUTOINCREMENT, run_id, item_id, at, kind, text` and index `(run_id, id)`.
  - **model_calls:** `ALTER TABLE model_calls ADD COLUMN run_id TEXT`.
  - **Web:** mirror the types in `web/src/api.ts`.
- [ ] **Step 4: Run the worker suite and the web typecheck.** Expected: PASS.
- [ ] **Step 5: Commit** "Factory: runs, run events and build settings".

### Task 2: Pi log parsing and feed lines

**Files:**
- Create: `factory/worker/src/run/pi-log.ts`
- Create: `factory/worker/test/run/pi-log.test.ts`
- Create: `factory/worker/test/fixtures/pi/*.jsonl`

**Interfaces:**
- **Produces:**
  ```ts
  type PiRound = { ok: boolean; error: string | null; sessionId: string | null;
                   usage: { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd: number };
                   feed: string[]; finalText: string }
  parsePiLog(jsonl: string): PiRound
  ```
- **Feed lines, exact formats:**
  - an edit or write tool gives `Edited <path>`;
  - a bash tool gives `Ran <command, first 80 chars>`, followed by ` (exit <n>)` when a result event carries an exit code;
  - an error assistant message gives `Agent error: <errorMessage>`.
- **Rules:**
  - Read tools are omitted from the feed.
  - `ok` is true only if at least one assistant `message_end` has a `stopReason` other than `error`.
  - Malformed lines are skipped.

- [ ] **Step 1: Confirm Pi 1.7.0's event and tool names.**
  - Install `@earendil-works/pi-coding-agent@1.7.0` into a scratch directory outside the repo and read its type definitions, for the `tool_execution_start` and end event fields and the tool names.
  - Write three fixtures that follow those types:
    - `ok-edit.jsonl`: a session, a read, an edit of `src/a.ts`, bash `npm test` exiting 1, and a final assistant `stop`;
    - `all-errors.jsonl`: every assistant message has `stopReason: "error"` and `errorMessage: "401 Unauthorized"`;
    - `garbage.jsonl`: valid lines mixed with non-JSON lines.
  - Record the confirmed field names in a comment at the top of `pi-log.ts`.
- [ ] **Step 2: Write the failing tests.**
  - "ok-edit gives ok, feed lines and summed usage": the feed equals `["Edited src/a.ts", "Ran npm test (exit 1)"]`, `ok` is true, and `costUsd` is the fixture's summed cost.
  - "all-errors is not ok": `ok` is false and `error` is "401 Unauthorized".
  - "garbage lines are skipped": it gives the same result as the valid lines alone.
- [ ] **Step 3: Run `npm test -w worker -- pi-log`.** Expected: FAIL.
- [ ] **Step 4: Implement `parsePiLog`.**
- [ ] **Step 5: Run the tests.** Expected: PASS.
- [ ] **Step 6: Commit** "Factory: read Pi's event log into feed lines and usage".

### Task 3: Sandbox outbound handler

**Files:**
- Create: `factory/worker/src/run/outbound.ts`
- Create: `factory/worker/test/run/outbound.test.ts`
- Modify: `factory/worker/src/tickets/github.ts` (export `installationToken(env, repo, fetchImpl?)`)

**Interfaces:**
- **Produces:**
  ```ts
  type OutboundCtx = { runId: string; repo: string; registries: string[]; roundToken: string | null;
                       budgetLeftUsd: () => Promise<number>; recordAgentCall: (u: { model: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd: number }) => Promise<void> };
  handleOutbound(request: Request, ctx: OutboundCtx, env: Env, fetchImpl?: typeof fetch): Promise<Response>
  class SandboxOutbound extends WorkerEntrypoint<Env, { runId: string }>
  ```
  `SandboxOutbound` builds `OutboundCtx` by calling the RunAgent named `runId`, through new RPCs on RunAgent (Task 6): `outboundContext()` and `recordAgentCall(u)`.
- **Behaviour:**
  - **GitHub:** requests to `github.com/<repo>.git/...` or `codeload.github.com` for the run's repo get `Authorization: Basic base64("x-access-token:" + token)`. Other repos get 403.
  - **Registries:** registry hosts are passed through with no token.
  - **OpenRouter:** these calls need `Authorization: Bearer <roundToken>` to match, otherwise 401.
    - If `budgetLeftUsd() <= 0`, the handler returns 402 with JSON `{"error":{"message":"Budget reached"}}`.
    - Otherwise it forwards like the spike's `forwardToOpenRouter` (spike `src/index.ts:429`): real key, gateway URL, `cf-aig-metadata {run, from:"sandbox"}`. It adds `usage: {include: true}` to JSON request bodies.
    - It reads usage from the response, either the JSON body or the final SSE `data:` chunk that carries `usage`, without buffering the stream for the client. It then calls `recordAgentCall`.
  - **Everything else:** 403.

- [ ] **Step 1: Write the failing tests.** Each uses a fake fetch that records the forwarded request.
  - "git to own repo gets basic token"
  - "git to another repo is 403"
  - "npm allowed only when listed"
  - "unknown host 403"
  - "model call without round token 401"
  - "model call over budget 402 and not forwarded"
  - "streamed model call records usage from final chunk": the SSE body ends with `data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0.002}}`. The test expects `recordAgentCall` with `costUsd` 0.002, and the client receives the full stream unchanged.
  - "JSON model call records usage"
- [ ] **Step 2: Run `npm test -w worker -- outbound`.** Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Tee the response stream: one branch goes to the client, the other is scanned for the usage chunk inside `ctx.waitUntil`.
  - Export `installationToken` from github.ts unchanged.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** "Factory: sandbox outbound handler with git token, registries and budget".

### Task 4: CodeSandbox container and the SandboxClient seam

**Files:**
- Create: `factory/worker/src/run/sandbox.ts`
- Create: `factory/worker/images/sandbox/Dockerfile`
- Create: `factory/worker/test/support/fake-sandbox.ts`
- Create: `factory/worker/test/run/fake-sandbox.test.ts`
- Modify: `factory/worker/wrangler.jsonc`, `factory/worker/src/index.ts` (exports), `factory/worker/src/env.ts`

**Interfaces:**
- **Produces:**
  ```ts
  interface SandboxClient {
    start(): Promise<{ startCount: number }>;            // ensure container up; startCount increments when the disk was fresh
    exec(command: string, opts?: { cwd?: string; timeoutS?: number }): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>;
    writeFile(path: string, content: string): Promise<void>;
    readFile(path: string): Promise<string | null>;      // null when missing
    snapshot(): Promise<void>;                            // repo + /root/.pi to DO storage
    restore(): Promise<boolean>;
    destroy(): Promise<void>;
  }
  sandboxFor(env: Env, runId: string): SandboxClient     // stub of CodeSandbox named runId
  class CodeSandbox extends DurableObject<Env>            // implements the above via ctx.container, as spike src/index.ts:138-260
  ```
- **Config:**
  - wrangler gets a `containers` entry for `CodeSandbox`, with image `./images/sandbox/Dockerfile` and `instance_type` `standard-1`.
  - New DO bindings: `CODE_SANDBOX` and `RUN_AGENT`.
  - A DO migration `{tag: "v2", new_sqlite_classes: ["CodeSandbox", "RunAgent"]}`.
  - `#ensure` starts with `enableInternet: false` and intercepts all outbound traffic through `ctx.exports.SandboxOutbound({ props: { runId } })`.
- **Dockerfile:** as `spikes/cf-factory/images/sandbox/Dockerfile`, with Pi `1.7.0`, and the sandbox-shim copied from `cloudflare/sandbox:1.0.3`.
- **`FakeSandbox implements SandboxClient`:** an in-memory file map, a scripted `exec` keyed by command prefix, and a `lose()` that empties files and bumps `startCount`.

- [ ] **Step 1: Write the failing test.** "FakeSandbox scripted exec and lose": after `lose()`, `readFile` returns null and `start().startCount` is 2.
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Implement the interface, the fake, the CodeSandbox DO, and the config.**
- [ ] **Step 4: Check the build.** Run `cd factory/worker && npx tsc --noEmit && npx wrangler deploy --dry-run -c wrangler.jsonc`. Expected: no type errors, and the dry run lists the `CodeSandbox` container and the new bindings. This builds the image locally and doesn't touch remote.
- [ ] **Step 5: Commit** "Factory: code sandbox container behind a client seam".

### Task 5: Plan and review judgments

**Files:**
- Modify: `factory/worker/src/judge/schemas.ts`, `factory/worker/src/judge/judge.ts`
- Create: `factory/worker/src/judge/prompts/plan.md`, `factory/worker/src/judge/prompts/review.md`
- Test: `factory/worker/test/judge.test.ts`

**Interfaces:**
- **Produces:**
  ```ts
  const Plan = z.object({ task: z.string(), acceptanceCriteria: z.array(z.string()).min(1).max(10),
    installCommand: z.string().nullable(), checkCommand: z.string().nullable(), question: z.string().nullable() });
  const Review = z.object({ verdict: z.enum(["approve", "revise", "ask"]), feedback: z.string(),
    concerns: z.array(z.string()).max(10), question: z.string().nullable() });
  plan(deps: JudgeDeps & { runId: string; budgetLeftUsd: () => Promise<number> }, ticket: Ticket, readinessSummary: string | null, notes: string[]): Promise<Plan>
  review(deps: same, input: { plan: Plan; diff: string; check: { ran: boolean; exitCode: number | null; output: string }; round: number; maxRounds: number; strong: boolean; notes: string[] }): Promise<Review>
  class BudgetReachedError extends Error
  ```
- **Behaviour:**
  - Both use the existing structured-output path in judge.ts.
  - `review` uses step `review_strong` when `strong` is set.
  - Both record through `recordModelCall` with `runId`.
  - Both throw `BudgetReachedError` before calling the model when `budgetLeftUsd() <= 0`.
  - The diff is capped at 60,000 characters with a `[diff truncated]` marker.
  - `notes` (answers, nudges and ticket updates) go into the prompt as `<notes>` and are marked as coming from the user.
  - Ticket text stays marked untrusted, as in `ticketText`.

- [ ] **Step 1: Write the failing tests** (ScriptedChatModel).
  - "plan records a model call with runId and step plan"
  - "review strong uses review_strong model"
  - "budget exhausted throws BudgetReachedError without a model call"
  - "diff over 60,000 chars is truncated with marker"
- [ ] **Step 2: Run `npm test -w worker -- judge`.** Expected: FAIL.
- [ ] **Step 3: Implement the schemas, functions and prompts.**
  - The plan prompt asks for an install command and a check command inferred from the repo's manifest files, both null when unknown. It asks for a question only when the ticket can't be built without one.
  - The review prompt rules:
    - It judges the diff against the acceptance criteria and the check.
    - It returns `revise` with concrete feedback while rounds remain.
    - On `strong`, it returns `revise` if the check failed without a clear reason.
    - It returns `ask` only for a decision only the user can make.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Commit** "Factory: plan and review judgments for builds".

### Task 6: RunAgent, the happy path to a PR

**Files:**
- Create: `factory/worker/src/run/run-agent.ts`, `factory/worker/src/run/github-pr.ts`, `factory/worker/src/run/brief.ts`
- Create: `factory/worker/test/run/run-agent.test.ts`, `factory/worker/test/run/github-pr.test.ts`
- Modify: `factory/worker/src/index.ts` (export RunAgent)

**Interfaces:**
- **Consumes:** `SandboxClient` (Task 4), `parsePiLog` (Task 2), `plan`/`review` (Task 5), and the repo run functions (Task 1).
- **Produces:**
  ```ts
  type RunHooks = { sandbox?: () => SandboxClient; judge?: { plan; review }; github?: PrClient; adapter?: () => Promise<TicketAdapter>; now?: () => number; db?: SqlDb; onFinished?: (projectId: string) => Promise<void> };
  class RunAgent extends DurableObject<Env> {
    hooks: RunHooks;
    start(runId: string): Promise<void>;            // sets running, schedules alarm now
    alarm(): Promise<void>;                          // advances one step
    outboundContext(): Promise<{ repo; registries: string[]; roundToken: string | null; budgetLeftUsd: number }>;
    recordAgentCall(u): Promise<void>;              // recordModelCall(step "build", runId, itemId)
  }
  interface PrClient {
    branchExists(repo: string, branch: string): Promise<boolean>;
    openPullRequest(repo: string, p: { head: string; base: string; title: string; body: string; draft: boolean }): Promise<{ number: number; url: string }>;
    getPullRequest(repo: string, n: number): Promise<{ state: "open" | "closed"; merged: boolean }>;
    defaultBranch(repo: string): Promise<string>;
  }
  githubPrClient(env: Env, fetchImpl?: typeof fetch): PrClient
  prBody(input: { ticketKey; ticketUrl; plan: Plan; concerns: string[]; check: {...}; rounds: number; spentUsd: number; strong: boolean }): string
  piPrompt(plan: Plan, notes: string[], feedback: string | null): string
  ```
- **The steps.** One step per alarm. `stage` and `stageTimes` are updated, and each step appends feed lines through `appendRunEvent`.
  1. **setup:**
     - `start()`; clone `https://github.com/<repo>.git` into `/workspace/repo` (`--depth 50`); `git checkout -b <branch>`.
     - If the plan has an install command, run it after planning (timeout 600 s). A non-zero exit appends `Install failed (exit n); the check will be skipped` and sets `checkSkipped`.
     - Post the `Started building.` ticket comment.
     - Feed: `Branch <branch> created`.
  2. **plan:** `plan(...)`; feed `Plan ready: <n> acceptance criteria`. A non-null `question` pauses as needs-you (Task 7; until then treat it as failed in this task's tests).
  3. **build round N:**
     - Write the prompt to `/tmp/pi/prompt-N.txt` and grant a fresh round token.
     - Launch detached exactly as the spike's `run_pi` (`setsid nohup bash -lc '…' &`), with `--continue` from round 2. The model comes from `modelFor("build", settings)`.
     - Feed: `Coding agent started (round N)`.
     - Later alarms (every 5 s) read `/tmp/pi/round-N.exit`. When it exists, `parsePiLog` on `/tmp/pi/round-N.jsonl`: append its feed lines, and store the jsonl in DO storage under `transcript:<round>`.
     - Revoke the round token.
     - `ok === false` ends the run as `failed` with outcome `Coding agent failed: <error>`.
     - A round longer than 900 s is killed (`pkill -f '[p]i --mode json'`) and ends as failed with outcome `Coding agent timed out`.
  4. **review:**
     - Run the check, if it isn't skipped and exists (timeout 600 s). Feed: `Check: <command> (exit n)`.
     - `git add -N . && git diff HEAD`. An empty diff ends the run as `failed`, outcome `No changes made`.
     - `review(...)`.
     - `revise` with rounds left: feed `Review: revise (round N)`, then back to build with the feedback.
     - `approve`, or rounds exhausted: on to pr, keeping the concerns.
     - `ask` pauses (Task 7).
  5. **pr:**
     - Commit as `phil <phil@users.noreply.github.com>` with message `<ticket key>: <ticket title>`.
     - `git push origin <branch>`, then set `branchPushed`.
     - `openPullRequest` against `defaultBranch`, with `draft` true on high-risk.
     - Post the `PR opened: <url>` ticket comment.
     - Set the run to `pr_open` and the item to `pr_open`. Feed: `PR #<n> opened`.
     - Call `hooks.onFinished(projectId)`.
- **PR body.** It must contain the line `Ticket: <key> (<url>)` and none of the words `Fixes`, `Closes` or `Resolves`. It includes the acceptance criteria and the concerns, flagged as `⚠️`. When the check didn't run, it says `The check was not run: <reason>`.

- [ ] **Step 1: Write the failing tests** (`runInDurableObject` to set hooks, `runDurableObjectAlarm` to step, FakeSandbox, scripted judge, a fake PrClient, and the local fake adapter recording comments).
  - "happy path reaches pr_open": the feed contains the following, in order:
    1. `Branch phil/hha-1 created`
    2. `Plan ready: 2 acceptance criteria`
    3. `Coding agent started (round 1)`
    4. `Edited src/a.ts`
    5. `Check: npm test (exit 0)`
    6. `PR #7 opened`

    Also: the comments are `["Started building.", "PR opened: https://github.com/o/r/pull/7"]`, and `stageTimes` has an `end` for every stage.
  - "revise loops up to 2 feedback rounds on full path then opens PR with concerns": round 3 is launched with `--continue`, and no round 4 happens.
  - "high_risk: 3 feedback rounds, review_strong, draft PR"
  - "Pi all-errors log fails the run with the agent error" (Review Focus 1): the outcome is `Coding agent failed: 401 Unauthorized`, and `openPullRequest` is never called.
  - "install fails: check skipped, PR body says check not run" (Review Focus 2)
  - "empty diff fails with No changes made"
  - **github-pr.test.ts:**
    - "prBody references ticket without closing keywords"
    - "openPullRequest posts draft flag"
- [ ] **Step 2: Run `npm test -w worker -- run-agent github-pr`.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and the full worker suite.** Expected: PASS.
- [ ] **Step 5: Commit** "Factory: run agent builds an item to a pull request".

### Task 7: RunAgent, needs-you, nudges, budget, stop and lost sandbox

**Files:**
- Modify: `factory/worker/src/run/run-agent.ts`
- Test: `factory/worker/test/run/run-agent.test.ts`

**Interfaces:**
- **Produces, as RunAgent RPCs:**
  - `answer(text: string): Promise<void>`
  - `nudge(text: string, from: "user" | "ticket"): Promise<void>`
  - `stop(reason: "user" | "closed" | "unlabeled"): Promise<void>`
  - `raiseBudget(usd: number): Promise<void>`
  - `hold(): Promise<void>` and `release(): Promise<void>`, for project pause.
- **Rules:**
  - **Questions.** A plan or review `question`, or verdict `ask`, sets `status: "needs_you"`, `questionKind: "ask"` and `question`. Feed: `Asked you: <question>`. Then `onFinished(projectId)`, which frees the slot.
    - `answer` appends `You answered: <text>` and adds the text to notes. It sets `status: "queued"`, so the ProjectAgent restarts the run when the slot is free (Task 8 calls `start` again). The run resumes at the step that asked.
  - **Budget.** `BudgetReachedError`, or a Pi round whose log shows a 402 "Budget reached" error, sets `needs_you` with `questionKind: "budget"` and the exact question from Global Constraints.
    - `raiseBudget(usd)` sets `budgetUsd` to that value (it must be greater than `spentUsd`) and appends `Budget raised to $X.XX`. It then queues the run as `answer` does, and the interrupted step or round runs again.
  - **Nudges.** `nudge` appends `Nudge from you: <text>` or `Ticket updated: <text>` and queues the text in `nudges`. At the next round's prompt, the nudges move into notes, with feed `Nudge delivered`.
  - **Stop.** `stop` kills Pi, never pushes, and sets the run to `stopped` (outcome `Stopped by you`, `Ticket closed` or `Label removed`). For a user stop it sets the item to `stopped`; for closed or unlabeled the ProjectAgent drops the item. It calls `destroy()` on the sandbox, then `onFinished`.
  - **Lost sandbox.**
    - After each finished round, call `snapshot()`.
    - If a step finds `start().startCount` has grown since the last step, restore the snapshot. If the round was in flight, relaunch it with `--continue`. Feed: `Sandbox restarted; resuming round N`.
    - If `restore()` returns false, restart the round from a fresh clone. Feed: `Sandbox restarted; starting round N again`.
  - **Hold.** `hold` takes effect at the next round boundary: status `held`, feed `Project paused; holding after this round`. `release` sets the run back to `queued`.

- [ ] **Step 1: Write the failing tests.**
  - "plan question pauses as needs_you and frees the slot": `onFinished` is called and the status is `needs_you`.
  - "answer queues and resumes at the asking step with the answer in notes"
  - "budget reached mid-round pauses as budget, raiseBudget resumes" (Review Focus 4): FakeSandbox's Pi log has the 402 error, and the question equals `Budget reached ($5.00). Raise it or stop.`
  - "nudge is delivered in the next round prompt"
  - "stop by user: no push, sandbox destroyed, item stopped"
  - "lost sandbox mid-round restores and relaunches" (Review Focus 3): `FakeSandbox.lose()` is called between alarms.
  - "hold waits for round end"
- [ ] **Step 2: Run `npm test -w worker -- run-agent`.** Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and the full suite.** Expected: PASS.
- [ ] **Step 5: Commit** "Factory: builds ask, take nudges, respect budgets and survive a lost sandbox".

### Task 8: ProjectAgent, the build slot and ticket events during a build

**Files:**
- Modify: `factory/worker/src/project-agent.ts`
- Test: `factory/worker/test/project-agent.test.ts`

**Interfaces:**
- **Consumes:** the RunAgent RPCs (Tasks 6 and 7), `nextQueuedItem`, `createRun`, `activeRun`.
- **Produces, as ProjectAgent RPCs (all through `serial`):**
  - `requestBuild(projectId, itemId)`: sets `buildQueuedAt` and pumps.
  - `pumpBuilds(projectId)`
  - `runFinished(projectId)`: the RunAgent's `onFinished` points here.
  - `retryBuild(projectId, itemId, note: string | null)`
  - `answerRun(projectId, itemId, text)`
  - `nudgeRun(projectId, itemId, text)`
  - `stopRun(projectId, itemId)`
  - `raiseRunBudget(projectId, itemId, usd)`
- **`hooks.runAgent?: (runId) => RunAgentStub`,** for tests.
- **Rules:**
  - **Auto-start.** When `runDue`'s intake returns `ready`, set `buildQueuedAt = now()` and pump. Items that were already `ready` before deploy keep `buildQueuedAt` null; they start only on `requestBuild`.
  - **pumpBuilds:**
    1. If the project is paused, or `activeRun` exists, do nothing.
    2. Otherwise, first resume a run with status `queued` (answered or budget-raised), oldest first.
    3. Else take `nextQueuedItem`: `createRun` with attempt n, `budgetUsd = buildBudget(project)` and the branch name (see Retry), set the item to `building`, then call `RunAgent.start`.
  - **Retry.** Allowed when the item is `failed` or `stopped`, the latest run is `needs_you` (budget), or the item is `pr_open` and `getPullRequest` reports closed and not merged. Otherwise the API gets 409.
    - The new attempt's branch is `phil/<key>` if no earlier attempt pushed, else `phil/<key>-<attempt>`.
    - The `note`, when given, becomes the first nudge.
  - **Ticket events while `building`:**
    - `closed` or `unlabeled` calls `stopRun` with that reason, then the existing `drop`.
    - `edited` or `commented` (non-Phil) calls `RunAgent.nudge("<event summary>", "ticket")`.
    - `@phil recheck` calls `nudge` with the comment text. Readiness is not rerun.
  - **pr_open:** `closed` or `unlabeled` drops the item only. The PR is left alone.
  - **Pause.** Pausing calls `hold()` on the active run. Resuming calls `release()` and pumps.

- [ ] **Step 1: Write the failing tests.**
  - "item reaching ready after intake starts a build when slot free": the run is created and `start` is called on the fake RunAgent stub.
  - "second ready item waits until runFinished"
  - "already-ready item does not auto-start; requestBuild starts it"
  - "needs_you run frees slot; answered run resumes before new items"
  - "ticket closed mid-build stops run without push and drops item; next item starts" (Review Focus 5)
  - "ticket edit mid-build becomes a ticket nudge"
  - "retry after pushed branch uses phil/hha-1-2 and carries the note"
  - "retry on pr_open requires closed unmerged PR"
  - "pause holds the active run; resume releases and pumps"
- [ ] **Step 2: Run `npm test -w worker -- project-agent`.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run the tests and the full suite.** Expected: PASS.
- [ ] **Step 5: Commit** "Factory: one build per project, queued from ready, steered by ticket events".

### Task 9: API for runs

**Files:**
- Modify: `factory/worker/src/api.ts`, `factory/worker/src/db/repo.ts` (`listItemsWithAttention`)
- Test: `factory/worker/test/api.test.ts`

**Interfaces:**
- **`GET /api/items/:id`** adds:
  - `run`: the latest `Run`, or null;
  - `feed`: `RunEvent[]` for that run;
  - `runs`: earlier attempts, each `{id, attempt, status, outcome, spentUsd, startedAt, endedAt}`.

  It accepts `?after=<eventId>` to return only newer feed events.
- **`GET /api/projects/:id/items`:** each item gains `run: { status, stage, startedAt, lastActivityAt, endedAt, spentUsd, prUrl, draft, stuck: boolean, needsYou: boolean } | null`.
  - `stuck` is `status === "running" && now - lastActivityAt > 300_000`.
  - `needsYou` is `status === "needs_you"`.
- **`POST /api/items/:id/<verb>`,** with `verb` in `start | stop | answer | nudge | retry | budget`.
  - Bodies are zod-checked: `answer` and `nudge` take `{ text: string 1..4000 }`, `retry` takes `{ note?: string ≤4000 }`, and `budget` takes `{ usd: number > 0 ≤ 1000 }`.
  - Each looks up the item's project and calls the matching ProjectAgent RPC (`getByName(projectId)`).
  - Not allowed in the current state: 409 `{error: "<reason>"}`.

- [ ] **Step 1: Write the failing tests.**
  - "item detail includes run, feed and attempts; after= filters feed"
  - "items list flags stuck after 5 minutes quiet"
  - "answer requires needs_you (409 otherwise)"
  - "nudge text over 4000 chars is 400"
  - "retry forwards note"
  - "budget must exceed spend (409)"
- [ ] **Step 2: Run `npm test -w worker -- api`.** Expected: FAIL.
- [ ] **Step 3: Implement**, extending `route()` to 3-segment item paths.
- [ ] **Step 4: Run the tests and the full suite.** Expected: PASS.
- [ ] **Step 5: Commit** "Factory: API to follow and steer a build".

### Task 10: Web, the item page mid-run and the queue line

**Files:**
- Modify: `factory/web/src/pages/ItemDetail.tsx`, `factory/web/src/pages/Queue.tsx`, `factory/web/src/api.ts`, `factory/web/src/format.ts`, `factory/web/src/pages/ProjectForm.tsx`
- Test: `factory/web/src/pages/ItemDetail.test.tsx`, `Queue.test.tsx`, `ProjectForm.test.tsx`

**Interfaces:**
- **Consumes:** the Task 9 API.
- **Produces, in `format.ts`:** `formatDuration(ms): string` gives `"14 min"`, `"1 h 5 min"`, `"20 s"`. `formatCost` keeps its current output.
- **Item page.** Layout A, one column, top to bottom:
  1. **Stage pills,** `Triage · Ready · Plan · Build · Review · PR`: done ones marked ✓, the current one highlighted, from the item state plus `run.stage`.
  2. **Status line:** `Running <duration> · last activity <duration> ago`, and when done `Finished in <duration> · <cost>`.
  3. **Banner:**
     - **needs-you:** the question, with a textarea and **Answer**. For budget, a number input and **Raise budget**, plus **Stop**.
     - **stuck:** `No activity for <duration>.` with a **Stop** button.
  4. **Feed:** time and text per line, appended live.
  5. **Nudge box,** shown while the run is active: a textarea and **Send**.
  6. **Buttons:** **Start build** when the item is `ready` and not queued. **Retry** (with an optional note) when the API allows it. **Stop** while running.
  7. **PR link,** with a draft badge, when present.
  8. **Earlier attempts:** a compact list.

  The existing per-step cost table stays below.
- **Polling.** The item page polls `getItem(id, after)` every 2,000 ms while `run.status` is `running`, `queued` or `needs_you`, pausing when the tab is hidden, like Queue. Otherwise it loads once.
- **Queue line.** The State column shows the stage and `· <duration> · active <duration> ago`, with a `Needs you` (yellow) or `Stuck?` (red) badge. A finished item shows its outcome or `PR opened` with `took <duration> · <cost>`.
- **Project form:** a number input for "Build budget per attempt (USD)" (default 5) and a multi-select for "Package registries" (npm, PyPI, crates.io, Go, RubyGems).

- [ ] **Step 1: Write the failing tests** (stubFetch and fake timers).
  - "running item shows stages, status line and feed; polls and appends new lines"
  - "needs_you shows question and posts answer"
  - "budget question shows raise budget input and posts usd"
  - "stuck shows banner"
  - "nudge posts text and clears box"
  - "retry shown for failed item and sends note"
  - "queue shows Needs you and Stuck? badges and finished duration/cost"
  - "project form saves budget and registries"
- [ ] **Step 2: Run `npm test -w web`.** Expected: FAIL.
- [ ] **Step 3: Implement.** All ticket and agent text renders as text, never HTML.
- [ ] **Step 4: Run the tests, `npm run typecheck -w web` and `npm run build -w web`.** Expected: PASS.
- [ ] **Step 5: Commit** "Factory: item page follows a build live; queue shows run state".

### Task 11: Deploy notes

**Files:**
- Modify: `factory/infra/README.md`

- [ ] **Step 1: Document the GitHub App permission change.** The app now needs:
  - Contents: Read and write;
  - Pull requests: Read and write;
  - Metadata: Read.

  Each installation has to accept the new permissions.
- [ ] **Step 2: Document the deploy and what to check after it.**
  - Deploying needs Docker running locally to build the sandbox image. Migration 0005 runs before the deploy.
  - Items already `ready` show **Start build**.
  - Check the first live run on the item page.
- [ ] **Step 3: Commit** "Factory: deploy notes for builds".
