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
