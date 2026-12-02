# Spike: Phil in a Cloudflare Container, its code in a Cloudflare Sandbox

Date: 2026-12-01. Status: **concluded, the approach works.** It covers phase 0 spike 1 (engine in the cloud), most of spike 4 (secrets and egress), and a first look at spike 3 (model calls through Cloudflare, with cost data). Code: `spikes/cf-factory/` (throwaway). Brief: `docs/superpowers/specs/2026-11-30-software-factory-brief.md`.

## Question

Can Phil's Python engine run unchanged in a Cloudflare Container, with the repo it works on in a separate Cloudflare Sandbox, and with no secret ever inside either container?

## What was built

- **A Worker** with two Durable Object classes, each holding one container:
  - `PhilRunner`: a Python 3.14 image with Phil installed from `uv.lock`, plus a small runner.
  - `CodeSandbox`: a Debian image with git, Python and pytest. The repo is cloned here.
- **Both containers start with internet off.** Every outbound request goes through a Worker outbound handler:
  - From Phil: `http://sandbox.internal/*` becomes an RPC call on that item's `CodeSandbox` (exec, upload, download, clone). `https://openrouter.ai/*` is forwarded with the real key, read from **Secrets Store** inside the Worker. Everything else gets a 403.
  - From the sandbox: GitHub only, for the clone.
- **Phil's code is unchanged.** The runner swaps two seams at import time:
  - deepagents' `FilesystemBackend`, behind the agents' read, edit, grep and glob tools, becomes a sandbox-backed backend. It subclasses deepagents' `BaseSandbox`, which needs only `execute`, `upload_files`, `download_files` and `id`.
  - `phil.agents.tools.run_command`, which runs after Phil's own permission check, sends the command to the sandbox.
- **The run is Phil's real `quick_implementer`,** called through `invoke_agent` with its prompts, contract checks and telemetry. The task was a check task on `octocat/Hello-World`: "add a second line Hello from Phil to README", with check `grep -q Phil README`. The model was Claude Haiku 4.5 via OpenRouter.

## Results (deployed on Workers Paid)

| Measure | Value |
|---|---|
| Outcome | Valid `TaskResult`, check passed, change committed in the sandbox (`README | 1 +`) |
| Phil container start (to runner launched) | 5.3 s (5.4 s locally) |
| Clone into the sandbox (includes the sandbox's cold start) | 6.5 s (1.5 s locally on a warm sandbox) |
| Agent time | 8.6 s |
| Whole run inside the container | 18.4 s |
| Sandbox calls from the agent | 6 exec calls, median **81 ms**, max 141 ms, 0.5 s in total |
| Tokens and cost | 26,219 in / 786 out, **$0.013**, recorded by Phil's own telemetry |

Each remote tool call costs about 80 ms. A heavy run makes a few hundred tool calls, which adds roughly 30 s against runs that take many minutes. **The split costs little.**

## Findings

1. **Phil runs as is.** Python 3.14, LangGraph, deepagents and the OpenRouter SDK all work in a Container image. The LangGraph.js rewrite is off the table.
2. **The swap points are small.** They are the backend, which deepagents already abstracts, and `run_command`. Phil's permission checks still run in Phil, before the command goes to the sandbox.
3. **deepagents refuses path permissions on a backend that can run commands.** It raises `NotImplementedError` on Phil's `.git` and `phil.toml` write rules. The fix that matches Phil's design: the file tools get a files-only view of the sandbox, and commands go only through Phil's own shell tool. The product version should build this on purpose, not patch it in.
4. **The image must install from `uv.lock`.** Plain `pip install` of the wheel pulled deepagents 0.7.43 instead of the locked 0.7.19, and the newer one behaves differently. The spike exports the lock (`uv export --frozen`) into the image.
5. **Secrets never enter a container.** Phil holds a dummy `OPENROUTER_API_KEY`, and the Worker adds the real one per request. The sandbox has no credentials at all. Both containers must trust Cloudflare's interception certificate:
   - Phil appends it to certifi's bundle at start.
   - The sandbox sets `GIT_SSL_CAINFO` and `SSL_CERT_FILE` for its commands.
6. **The outbound handler doubles as the bridge.** Intercepting plain HTTP to a made-up host (`sandbox.internal`) gives Phil an RPC channel to the sandbox with no public endpoint and no token.
7. **Path mapping.** Phil's agents see the repo at `/` (virtual mode). The sandbox backend maps that to `/workspace/repo` and maps the paths in results back.
8. **Platform notes:**
   - Containers need the Workers Paid plan.
   - Secrets Store allows one store per account during the beta (`default_secrets_store`).
   - A new `workers.dev` subdomain returned error 1042 for about a minute.
   - A status poll got one 401 right after the token secret was set. The new secret was most likely still reaching every edge location.
   - Cloudflare's bot protection blocks Python's default user agent.

## Not covered (still open)

- **Durable checkpointing:** spike 2. The spike's run is a single agent call with no checkpoints. Resuming after a host restart (SIGTERM, then 15 minutes before a kill) is still untested.
- **Pushing to GitHub:** the GitHub App token added by the Worker on `git push`. The interception pattern is the same one proven here for OpenRouter.
- **The full engine:** the engine (`run/engine.py`, worktrees, `store/`) still assumes a local repo and SQLite. This spike called one agent directly. Moving the engine needs the worktree to become the sandbox's repo, and state moved out of the container.
- **AI Gateway:** not tried. Cost came from Phil's own price book.
- **Prompt caching through the interception:** not measured. The task was too small to show it.

## Recommendation

Keep the brief's architecture:
- Phil runs in a Container driven by a Durable Object, and the code runs in a Sandbox.
- Secrets stay in the Worker, added by outbound handlers.
- In the product, both swaps become real code: a `CloudflareSandbox` backend, and a `run_command` that knows about the sandbox. They shouldn't be patched in at import time.
- Next spikes: the durable checkpointer (spike 2), then AI Gateway (spike 3).

## Spike 1b: Phil hands the ticket to Pi (option A)

Date: 2026-12-01. Status: **concluded, the handoff works.** The question was whether Phil can hand a whole ticket to an external coding agent running in the code sandbox, then check and review the result, send feedback, and get a second pass, without the sandbox holding a secret.

### What was built

- **The sandbox image** is now `node:24-trixie-slim` plus Pi 1.7.0 (`@earendil-works/pi-coding-agent`, installed with `--ignore-scripts`).
- **The sandbox's outbound handler** also forwards `https://openrouter.ai/api/v1/*`, adding the real key from Secrets Store, the same helper Phil's handler uses. Pi holds the dummy `OPENROUTER_API_KEY`. `NODE_EXTRA_CA_CERTS` makes Node trust the interception certificate.
- **A new runner, `phil_spike/handoff.py`,** selected by `runner: "handoff"`:
  - Phil writes the brief: task, acceptance criteria, check command and rules.
  - Pi runs detached in the sandbox with `pi --mode json --provider openrouter --model …`, and Phil polls for its exit file.
  - Phil runs the check, takes `git diff`, and runs its own `reviewer` agent on the diff.
  - Phil sends one feedback round to Pi with `--continue`, then checks and reviews again, and commits.
  - If the first review raises no problems, the feedback is a scripted follow-up (add a line `Reviewed by Phil`), so the resume path still runs. This run took that path.

### Results (deployed run `pi-real-2`, Claude Haiku 4.5 for both Pi and Phil's reviewer)

| Measure | Value |
|---|---|
| Outcome | Both rounds passed the check. The final diff has both lines, committed in the sandbox (`README | 2 ++`) |
| Pi round 1 | 9.2 s, 4 tool calls, 9,617 in / 557 out, **$0.0124** |
| Pi round 2 (feedback) | 12.3 s, 4 tool calls, 11,398 in / 489 out, **$0.0138** |
| Phil's reviews | Round 1 approved in 4.7 s ($0.0046). Round 2's review failed its evidence contract twice ($0.0124 spent) |
| Whole run in Phil's container | 51.8 s, including an 8.9 s clone |
| Sandbox calls from Phil | 18 exec calls, median **32 ms** |
| Prompt caching | None: Pi reported 0 cache reads and 0 cache writes |

For comparison, Phil's own quick implementer did round 1 of the same task in spike 1 for $0.013 with 26k input tokens. Pi used about 10k input tokens per round for about the same cost, because it also spent about 250 reasoning tokens (Pi's default thinking level is `medium`).

### Findings

1. **Option A works with a thin adapter.** The adapter's job is: upload the brief, start the agent detached, wait for an exit file, and read its event log. Nothing about Pi leaks into Phil's reviewer or check, which see only a diff and a check result.
2. **The secrets pattern extends to the sandbox.** The sandbox's outbound handler adds the model key exactly as Phil's does. The new risk: code in the sandbox, including the repo's own tests, can now spend on the model key through the handler, though it can never read the key. The product needs a per-item budget enforced in the handler, which can see every call.
3. **Pi exits 0 even when every model call failed.** The real outcome is in each assistant message's `stopReason` (`stop`, `toolUse`, `error`) and `errorMessage`. Pi also retries failed calls by itself (4 attempts offline). Adapters must judge a run from the event log, never from the exit code.
4. **Pi reports usage and cost itself** on every assistant message (`input`, `output`, `cacheRead`, `cacheWrite`, `reasoning`, and a `cost` breakdown). That gives two sources for a run's cost: the agent's own report and a count in the outbound handler. The handler count works for any agent, so it should be the budget's source of truth.
5. **Detached launch plus an exit file is the right shape.** The bridge call returns at once, so a long agent run never holds an HTTP request open, and a crashed or killed run is visible as a missing exit file.
6. **Resume is likely but not proven.** Round 2 used `--continue` and did the follow-up correctly. Its input tokens per call rose about 18%, which fits the round-1 conversation being carried over. The spike didn't record session IDs, so whether the same session continued isn't confirmed. Pi's session files live under `~/.pi/agent/sessions/<cwd>/`, which is on the sandbox's ephemeral disk: a sandbox restart loses them unless they're backed up.
7. **No prompt caching on this run, but the cause was the model, not the path.** Pi reported zero cache reads and writes. Spike 3 found why: Claude Haiku 4.5 only caches prompts of 4,096 tokens or more, and each of Pi's calls was about 2,400. Pi does add `cache_control` by default. On Claude Haiku 5.5 (minimum 512 tokens), the same run read most of its input from cache. Phil's own agent did cache in spike 1 (20.6k of its 26.2k input tokens were cache reads) because its prompt is over the minimum.
8. **A Phil problem, not a Pi one: the `reviewer` breaks its evidence contract on Haiku.** It has no tools, and its self-check cited prose ("review diff field …") as commands, so `check_evidence` rejected it. Recording the commands Phil really ran (the check and `git diff HEAD`) in the reviewer's command log didn't stop Haiku from citing prose. The full engine has the same exposure. Either the reviewer needs a stronger model, or reviewers without tools should have their evidence claims checked differently.

### Still open for the product

- Recovery when the sandbox restarts mid-run: back up Pi's session file, and resume, or restart from the brief (spike 2, below).
- Per-item spend limits in the outbound handler.
- Capture of the agent transcript (Pi's JSON events) as a run artifact for review and evals.
- A second external agent, such as Claude Code or Codex, to prove the adapter stays thin.

## Spike 2: surviving container loss

Date: 2026-12-01. Status: **concluded, both kinds of loss recover.** The question: if Phil's container or the sandbox dies mid-run (a host restart, a crash, a kill), does the run carry on from where it was, with no state held only on a container's disk?

### What was built

- **`phil_spike/durable.py`**, selected by `runner: "durable"`: the 1b handoff as a LangGraph graph (setup, pi, review, commit) with **a checkpointer whose state lives in PhilRunner's Durable Object**. It subclasses `InMemorySaver` and writes its whole state to `http://state.internal/save` after every `put` and `put_writes`. The Worker's outbound handler routes that host to the item's PhilRunner, which stores it.
- **The watchdog:** PhilRunner keeps the run request in its storage and sets an alarm every 15 s. If Phil's container isn't running and the run isn't marked done, the alarm relaunches it. The relaunched process finds a checkpoint for its thread (the item) and resumes the graph.
- **Sandbox snapshots:** after the clone and after each review, CodeSandbox tars `/workspace/repo` and `/root/.pi` (Pi's sessions) into its own storage. CodeSandbox counts container starts. A changed count tells Phil the sandbox's disk was lost, so Phil restores the last snapshot and relaunches the current Pi round, with `--continue` after round 1.
- **Every node can be re-entered after a crash.** It checks what already happened first: whether Pi's exit file exists, whether Pi is still running, whether the commit is already there.
- **Chaos routes** (`POST /items/:item/kill/phil` and `/kill/sandbox`) destroy one container without touching any storage. The driver kills Phil's container just after Pi's round 1 starts, and the sandbox just after round 2 starts.
- **Model access from the sandbox is narrowed,** following the security review of 1b:
  - only POST to `/api/v1/messages` or `/api/v1/chat/completions`
  - only with a per-round token Phil grants just before Pi starts and revokes when the round ends
  - Pi holds that token as its "API key", and the Worker swaps it for the real key

### Results (deployed run `chaos-1`)

| Event | What happened |
|---|---|
| Phil killed 0.4 s into Pi's round 1 | **Pi kept working in the sandbox,** unaffected. The alarm relaunched Phil about 13 s later (the container started in 173 ms, since the image was warm), and it logged "resuming from checkpoint". Pi's round had already finished, so Phil read its result (0 launches in that process), then reviewed and approved it |
| Sandbox killed 0.5 s into Pi's round 2 | Phil saw the start count go from 1 to 2, restored the "after round 1" snapshot (18 KB, 112 ms), and relaunched round 2. **Pi continued the same session** (`01a23596…` in both rounds), which confirms that `--continue` resumes when the session files are restored |
| Outcome | Both checks passed, and the commit has both lines. 70 s end to end, including both recoveries |
| Checkpoint writes | 32 saves, median 39 ms. The whole state grew to 127 KB (base64) by the end |
| Pi | Round 1 $0.0127, round 2 $0.0137, both through per-round tokens |

Phil's round-2 review asked for changes, rightly: the scripted follow-up ("add Reviewed by Phil") breaks the ticket's own acceptance criterion "No other file changes". The spike ends after round 2 regardless. In the product, this is the case where Phil should say the feedback and the ticket conflict, not loop.

### Findings

1. **A Durable Object is a sufficient home for run state.** Checkpoints, the run request, the restart log and the done flag all survive the container. The alarm makes a good watchdog: no external scheduler is needed, and Workflows isn't needed for this.
2. **The worker keeps going when Phil dies.** The agent's process belongs to the sandbox, not to Phil, so losing the orchestrator costs only the time to restart it. That is a real advantage of option A with a detached launch.
3. **Sandbox loss costs the current round, not the run.** Restoring a snapshot taken after each review, then relaunching with `--continue`, put Pi back in the same conversation. The work Pi had done in the killed round is lost and redone. Finer snapshots, or the Sandbox SDK's backups, could shrink that loss.
4. **Re-entrant nodes are the price.** Each node must work out what already happened before acting. The spike found two bugs of exactly this kind before deploying:
   - `pgrep` matched its own shell, so Pi always looked like it was running
   - after a restart, a fresh, empty sandbox would have looked like "Pi absent" and relaunched without a restore

   The fix for the second was to count starts when the status is read. The product needs these cases as tests.
5. **The spike's saver writes its whole state on every change,** and the state grows with the run (127 KB after one short ticket). The product needs a saver that writes one row per checkpoint and per write to the Durable Object's SQLite (or D1), and a typed serializer instead of pickle. The pickle is safe here only because Phil's container is the only writer of its Durable Object's checkpoint.
6. **Phil's local telemetry does not survive a restart.** The resumed process only had its own model calls in `phil.db`. In the product, telemetry must go to durable storage too, through the same state channel or a log pipeline.
7. **The model-access narrowing worked for Pi,** with no extra setup beyond the token. A denial outside a round wasn't tested directly. A separate OpenRouter key with a low credit limit for sandbox traffic would cap the damage further.

### Still open for the product

- A row-level checkpointer on the Durable Object's SQLite, with a typed serializer.
- Snapshots to R2 (or the Sandbox SDK's backups) for real repos, plus a size limit. Durable Object storage was fine for 18 KB.
- What happens when the review asks for changes the ticket contradicts: Phil should stop and comment, not loop.
- A test that model calls are refused outside a round, and per-item spend limits.
- A graceful SIGTERM path. The spike tested the harder case of an abrupt destroy, but a host restart gives 15 minutes, which could be used to snapshot and checkpoint before exit.

## Spike 3: AI Gateway, cost data and prompt caching

Date: 2026-12-01. Status: **concluded.** The gateway works in the outbound-handler pattern, but its cost data is incomplete for agents that stream Anthropic-format calls. Caching works, and its absence in 1b was down to the model.

### What was built

- **Model calls through the gateway:** the Worker's shared OpenRouter forwarder rewrites `https://openrouter.ai/api/v1/...` to `https://gateway.ai.cloudflare.com/v1/{account}/default/openrouter/v1/...`. It adds `cf-aig-authorization` with a gateway token from Secrets Store, and `cf-aig-metadata` with `{item, from}`, where `from` is `phil` or `sandbox`. Neither container changes, and neither holds the gateway token. Setting `AI_GATEWAY_ID` to `""` switches back to calling OpenRouter directly.
- **Reading the logs:** `GET /items/:item/gateway-logs` has the Worker read the gateway's logs with the same token and return the item's rows, so the token never leaves the Worker.
- **Set up by hand,** to be replaced by Terraform (see the brief):
  - the `default` gateway, created in the dashboard
  - a Cloudflare API token with AI Gateway Read and Run, stored in Secrets Store as `ai-gateway-token`
- **Security fix from the review of spike 2:** round tokens now expire on their own after 20 minutes, and both runners revoke them in a `finally` block, so an error or timeout can't leave sandbox model access open.

### Results (run `gw-1`: Pi on Claude Haiku 5.5, Phil's reviewer on Claude Haiku 4.5, all through the gateway)

| Calls | What the gateway logged |
|---|---|
| Phil's 4 reviewer calls (OpenRouter `/v1/chat/completions`, not streamed) | Tokens and cost **match Phil's own telemetry exactly**, for example 2,501 in, 603 out, $0.005516. Each row is tagged `{item: gw-1, from: phil}` |
| Pi's 5 calls (OpenRouter `/v1/messages`, Anthropic format, streamed) | Logged and tagged `{item, from: sandbox}`, with status and duration, **but 0 tokens and $0 cost**. Pi's own report for the same calls: 11.2k cache reads, 1.9k cache writes, 14 fresh input tokens, $0.0006 |
| Latency | No visible overhead: Pi's rounds took 9.2 s and 6.2 s through the gateway, against 6.2 s and 6.2 s direct (run `cache-1`). One run each, so that's noise-level evidence, not a measurement |

### Findings

1. **The gateway fits the pattern unchanged.** It's one URL rewrite and two headers in the Worker, for both Phil and the sandbox. Metadata per item works, so the gateway can be the per-ticket call log.
2. **The gateway's cost data can't be the budget's source of truth.** It parsed usage for non-streamed OpenAI-format calls, but recorded zero for Pi's streamed Anthropic-format calls through OpenRouter. Other agents will stream too. Options for the product, roughly in order of preference:
   - The Worker's forwarder reads usage from each response as it passes through (the final usage event of a stream, or the JSON body). This works for any agent, and the forwarder already sees every call.
   - Look up the cost by generation ID with OpenRouter's API.
   - Trust each agent's own report. This is the least preferred, since it depends on the agent.
3. **Prompt caching works through the interception and the gateway.** The 1b result was the model's minimum: Claude Haiku 4.5 needs 4,096 tokens before it caches, and Pi's calls were about 2,400. Pi adds `cache_control` by default. On Claude Haiku 5.5 (512-token minimum) most of Pi's input came from cache: in round 1, 5.7k cache reads against 8 fresh input tokens.
4. **Claude Haiku 5.5 is the right cheap model for workers.** Pi's two rounds cost $0.0006 with caching, against $0.026 on Haiku 4.5. That is 40 times cheaper, from both the lower price and the caching.
5. **The gateway stores prompts and responses by default.** For the factory, that means client code in Cloudflare's logs. Decide per project whether to send `cf-aig-collect-log-payload: false`, which keeps tokens, cost and timing but drops the bodies.
6. **Phil's `reviewer` broke its evidence contract on all four calls** on Haiku 4.5 this time: it cited `grep` commands it never ran. This is now the main blocker for Phil reviewing an external agent's work. Fix it before the product build, either with a stronger review model or a different evidence check for tool-less agents.

### Still open for the product

- Usage parsing in the forwarder, feeding the per-run and per-period budgets.
- Whether to keep OpenRouter behind the gateway, or call providers directly through the gateway with stored keys (BYOK) and Unified Billing. That would remove one hop and one key, at the cost of OpenRouter's model range.
- The log payload setting, and how long logs are kept.
- Everything above set up through Terraform.
