# Phil factory: infrastructure and setup guide

Follow these steps to deploy your own copy of the factory.

## What Phil does

Phil takes a ticket from GitHub or Linear and works out whether it is ready to build. Label an issue `phil` (or mention `@phil` in a comment) and Phil reads it, asks questions on the ticket when something is unclear or risky, and marks it ready when the goal is agreed. You watch the queue and chat with Phil in the web app. Once an item is ready, you can press **Start build**: Phil runs a coding agent in a sandbox container, checks the result and opens a pull request (phase 2, builds to PR). Phil never merges.

If you are upgrading from phase 1: items that were already `ready` before this deploy don't start on their own. Open each one and press **Start build**.

Cloudflare resources are declared with Terraform (this directory). The Worker's code is deployed with wrangler. The GitHub App and the Linear OAuth app are created by hand.

Mentions on public GitHub repos only count from owners, members and collaborators. Anyone else can comment, but Phil ignores them.

On Linear, mentions, labels and edits only count from people in the workspace. Phil ignores guests, deactivated accounts, apps and integrations. It checks each person through the API (the app's `read` scope covers this) and remembers the answer for 10 minutes.

While a project is paused, Phil doesn't act on `@phil` mentions (it only logs them), so mention it again after you resume the project.

## 1. Prerequisites

- A Cloudflare account on the Workers Paid plan.
- A domain on Cloudflare (a zone you control) for the factory's hostname, for example `phil.example.com`.
- Terraform 1.5 or newer.
- Node 22 and npm 11. Run `npm install` in `factory/` once.
- wrangler logged in: `npx wrangler login` (check with `npx wrangler whoami`).
- A Cloudflare API token for Terraform, exported as `CLOUDFLARE_API_TOKEN`. Give it edit permission on: D1, R2 Storage, Workers Scripts, Workers Routes (zone), Secrets Store, AI Gateway, and Access (Apps and Policies).
- The GitHub and Linear organisations you want Phil on.

Pick the hostname now. It appears in the webhook URLs below as `<domain>`.

## 2. Create the GitHub App

GitHub, Settings, Developer settings, GitHub Apps, New GitHub App.

- Name: `phil`. If taken, use the nearest free name such as `phil-factory`. The bot is then `<slug>[bot]`.
- Homepage URL: anything, for example `https://<domain>`.
- Webhook: active. URL `https://<domain>/webhooks/github`. Set a webhook secret and keep it: it becomes `TF_VAR_github_webhook_secret`.
- Repository permissions:
  - Issues: read and write
  - Metadata: read
  - Contents: read and write (chat reads the project's code with it; builds push a branch)
  - Pull requests: read and write (builds open the pull request)
  - Checks: read and write, Commit statuses: read and Actions: read and write (chat reads why a pull request's CI failed: check results, annotations and job logs; and reruns a pull request's checks)
- Subscribe to events: Issues, Issue comment, Pull request.
- Where can this app be installed: only on your account, unless you know you need otherwise.

Then:

1. Create the app, and note the **App ID** (`GITHUB_APP_ID`) and the **slug** from the app's URL (`GITHUB_APP_SLUG`).
2. Generate a private key. GitHub downloads a `.pem` file. Its contents become `TF_VAR_github_app_private_key`. Keep the file out of the repo.
3. Install the app on the repositories Phil should watch (Install App, choose repositories).

**Upgrading an app created for phase 1:** it needs Contents: Read and write, Pull requests: Read and write, and Metadata: Read. Change them in the app's Permissions & events page. GitHub then asks each installation to accept the new permissions (the installation owner gets an email and a banner on the installation page). Until an installation accepts, builds on its repositories cannot push or open pull requests.

**Upgrading for phase 3 (ticket sync):** Phil now keeps the ticket in step with its work, and learns when one of its pull requests is merged or closed. For an existing GitHub App, open Permissions & events, and under Subscribe to events tick **Pull request**, then save. Installations accept nothing new: Pull requests read and write was already granted for phase 2, and the pull request event needs no further permission. Without the subscription Phil still notices a merge or close, but only at its next 15-minute check instead of at once. On Linear nothing needs adding: the `Issue` resource type already delivers deletes (`remove`) along with state changes, and Phil reads both from the webhook you already have.

**Upgrading for CI checks in chat:** the chat's `get_pr_checks` tool tells you why a pull request is failing. For an existing GitHub App, open Permissions & events and set **Checks**, **Commit statuses** and **Actions** to Read-only, then save, and accept the new permissions on each installation. Until an installation accepts, the tool still shows the pull request and names the permission it lacks for the rest.

The chat's `rerun_checks` change reruns a pull request's checks, and needs more: set **Actions** and **Checks** to Read and write, then save, and accept the new permissions on each installation. Until an installation accepts, a rerun fails on the changes card, naming the permission to add.

Deploy notes for phase 3:

- Apply remote D1 migration 0009 with the same `migrations apply` command as step 6, after step 6's restore point and before the deploy.
- The migration marks every existing run that already has a pull request as `legacy`, with the time it ran (when ticket sync starts). The first check after the deploy looks at each of those pull requests on GitHub. One that GitHub says merged or closed before that time is recorded quietly: the run and the item are brought up to date (a merged one's item shows as merged), but the ticket gets no comment, label or status change. One still open then is treated like any of Phil's pull requests: when it merges or closes later, the ticket hears it in full. Expect no ticket comments from the first deploy. Apply the migration just before the deploy: a pull request that closes between the two is told in full.

## 3. Create the Linear OAuth app

Linear, Settings, API, OAuth applications, New.

- Name: `Phil`.
- Enable client credentials, and enable the app actor (so Phil acts as its own user, `actor=app`).
- Scopes: read and write.
- Callback URL: `https://<domain>/oauth/linear/callback`. Phil serves nothing there; it is only the landing page after the install below.
- Webhooks: enable. URL `https://<domain>/webhooks/linear`. Resource types: Issue, Comment, IssueLabel. Keep the signing secret: it becomes `TF_VAR_linear_webhook_secret`. Leave the "Agent session events" category off: Phil doesn't answer agent sessions yet, and enabling it makes Linear show Phil as unresponsive.
- Note the **client ID** (`LINEAR_CLIENT_ID`) and **client secret** (`TF_VAR_linear_client_secret`).

Install the app in your workspace as the app actor, with the `app:mentionable` scope so people can `@`-mention it. Client credentials alone let Phil comment, but the app won't appear in the mention picker. As a workspace admin, open this URL (with your client ID and domain) and approve. The browser then lands on a not-found page at the callback, which is expected:

```
https://linear.app/oauth/authorize?client_id=<LINEAR_CLIENT_ID>&redirect_uri=https%3A%2F%2F<domain>%2Foauth%2Flinear%2Fcallback&response_type=code&scope=read,write,app:mentionable&actor=app&prompt=consent
```

Then find the app user's ID (`LINEAR_APP_USER_ID`) and display name (`LINEAR_APP_HANDLE`). Phil uses the ID to ignore its own events and the display name to recognise mentions: Linear writes a mention of the app in the comment as `@<display name>`, for example `@phil` (the app user's handle, shown in brackets after its name on the app's page in Linear). Two ways:

- In the Linear API explorer or with `curl`, request a client-credentials token for the app, then run the GraphQL query `{ viewer { id displayName } }` with that token.
- Or run `{ users { nodes { id displayName app } } }` and take the node with `app: true`.

## 4. Apply the Terraform

Other values you need first:

- Your account ID and the zone ID of your domain (dashboard, right sidebar).
- The ID of the existing secrets store: `npx wrangler secrets-store store list --remote`. (One store per account during the beta. If none exists, create one with `npx wrangler secrets-store store create default_secrets_store --remote`.)
- An AI Gateway token. In the dashboard, AI, AI Gateway, `default`, Settings, turn on authentication and create a token. Gateway `default` already exists from the spikes. Terraform adopts it through `imports.tf` instead of recreating it.
- An OpenRouter API key.
- Your login email for Access.

Configure:

```sh
cd factory/infra
cp terraform.tfvars.example terraform.tfvars   # fill in account_id, zone_id, hostname, access_email, secrets_store_id
export CLOUDFLARE_API_TOKEN=...
export TF_VAR_openrouter_api_key=...
export TF_VAR_ai_gateway_token=...
export TF_VAR_github_app_private_key="$(cat /path/to/private-key.pem)"
export TF_VAR_github_webhook_secret=...
export TF_VAR_linear_client_secret=...
export TF_VAR_linear_webhook_secret=...
```

`terraform.tfvars` is gitignored and holds no secrets. Never write a secret value in a `.tf` or tfvars file.

Then:

```sh
terraform init
terraform plan
terraform apply
```

Read the plan before applying. Expect: D1 database, two Access applications (the factory and the webhook bypass) with their two policies, custom domain and six secrets to be created, and the AI Gateway to be imported (the gateway may show in-place changes to caching, rate limiting, logging and authentication, since Terraform now manages those settings).

Things to know:

- **Secret values end up in Terraform state.** The provider cannot read them back, but it stores what you supplied. Use a remote backend with encryption (for example an encrypted S3 bucket or Terraform Cloud) rather than local state, and never commit state. `.gitignore` already excludes it.
- **Secrets that already exist** in the store from the spikes (same names) make apply fail with a conflict. Either delete them (`npx wrangler secrets-store secret delete <store_id> --secret-id <id> --remote`) or import them (`terraform import 'cloudflare_secrets_store_secret.factory["<name>"]' <account_id>/<store_id>/<secret_id>`).
- **The custom domain needs the Worker to exist.** If apply fails on `cloudflare_workers_custom_domain`, finish steps 5 to 7, then run `terraform apply` again.
- **Resource support:** every resource here exists in provider 5.29.0 (`cloudflare_d1_database`, `cloudflare_ai_gateway`, `cloudflare_secrets_store_secret`, `cloudflare_zero_trust_access_policy`, `cloudflare_zero_trust_access_application`, `cloudflare_workers_custom_domain`). Nothing falls back to a manual step except the two apps above, the secrets store itself (one per account; Terraform only takes its ID, because the provider fails every apply on an adopted store), `ACCESS_TEAM_DOMAIN` (step 5) and the Worker code itself.
- **Webhooks bypass Access.** GitHub and Linear cannot log in, so a second Access application covers `<domain>/webhooks` and `<domain>/webhooks/*` with a bypass policy for everyone. Webhooks are authenticated by their HMAC signature (checked in the Worker), not by Access. Everything else on the hostname needs the Access login.
- **No `workers.dev` URL.** `wrangler.jsonc` sets `"workers_dev": false`, so the Worker is reachable only through the custom domain (Access, plus the webhook bypass).
- **`prevent_destroy`** is set on the AI Gateway, since it was adopted from the existing account. To remove it on purpose, edit the lifecycle block first.
- **AI Gateway log payload:** `ai_gateway_log_payload` (default false) controls `collect_logs`. Payloads contain ticket text, so turn it on only while debugging.

## 5. Copy the outputs into `wrangler.jsonc`

`terraform output` prints the values. Edit `factory/worker/wrangler.jsonc`:

| Field | Value |
| --- | --- |
| `d1_databases[0].database_id` | output `d1_database_id` |
| `secrets_store_secrets[*].store_id` (all six) | output `secrets_store_id` |
| `vars.ACCOUNT_ID` | your Cloudflare account ID |
| `vars.AI_GATEWAY_ID` | output `ai_gateway_id` (`default`) |
| `vars.ACCESS_AUD` | output `access_aud` |
| `vars.ACCESS_TEAM_DOMAIN` | your Zero Trust team domain, for example `myteam.cloudflareaccess.com` (dashboard, Zero Trust, Settings, Custom Pages, or the team name you chose at Zero Trust onboarding) |
| `vars.GITHUB_APP_ID` | the App ID from step 2 |
| `vars.GITHUB_APP_SLUG` | the app slug from step 2 |
| `vars.LINEAR_CLIENT_ID` | the client ID from step 3 |
| `vars.LINEAR_APP_USER_ID` | the app user's ID from step 3 |
| `vars.LINEAR_APP_HANDLE` | the app user's display name from step 3, without the `@` |
| `vars.NOTIFY_FROM` | the sending address, `phil@philagent.dev` by default. Change it only if you use another domain (see "Email and the factory budget" below) |

None of these are secret, so committing them is fine. The secret names in `secrets_store_secrets` must stay as they are: they match what Terraform created.

## 6. Run the D1 migrations

If you are upgrading an existing database, take a restore point first. Migration `0005_runs.sql` rebuilds the `items` table, so you'll want a way back if it goes wrong. D1 Time Travel keeps 30 days of history. Note the current bookmark before you migrate:

```sh
cd factory/worker
npx wrangler d1 time-travel info phil-factory
```

Keep the bookmark it prints. To go back, run `npx wrangler d1 time-travel restore phil-factory --bookmark=<bookmark>`. Alternatively, `npx wrangler d1 export phil-factory --remote --output=backup.sql` takes a full copy.

Then apply the migrations:

```sh
cd factory/worker
npx wrangler d1 migrations apply phil-factory --remote
```

Migration `0005_runs.sql` (runs, and the new item states) must be applied before the deploy in step 7, so the new Worker never sees the old schema. It rebuilds the `items` table and copies the rows over.

## 7. Build the web app and deploy

From `factory/`:

```sh
npm run build -w web
npx wrangler deploy -c worker/wrangler.jsonc
```

If step 4's apply stopped at the custom domain, run `terraform apply` once more in `factory/infra`.

Deploying now also builds and pushes the sandbox container image (`worker/images/sandbox/Dockerfile`), so **Docker must be running locally**. The first deploy is slower because of the image. The deploy also adds the `RunAgent` and `CodeSandbox` Durable Objects (wrangler migration `v2`).

After the deploy:

- Items that were already `ready` now show **Start build**. Nothing starts on its own.
- Start a build on a small, low-risk ready item and follow the first live run on the item page (steps, log, cost). Then work through the real-sandbox checks below.

## Chat attachments

Files attached in the chat are stored in an R2 bucket, `phil-factory-attachments`, declared in `main.tf` as `cloudflare_r2_bucket.attachments`. A lifecycle rule (`cloudflare_r2_bucket_lifecycle.attachments`) deletes every object 180 days after it was written; change `max_age` (in seconds) there to keep files for a different time. The Worker binds the bucket as `ATTACHMENTS` (`r2_buckets` in `wrangler.jsonc`). A file that was uploaded but never sent is deleted after a day, together with its row in D1.

If you are upgrading from an earlier version, this is the final deploy order for chat attachments, reruns and revisions. Do these in this order, each before the next:

1. **Apply Terraform** (step 4) so the bucket and its lifecycle rule exist. The bucket must exist when the Worker deploys, or the deploy fails. Your API token needs edit permission on R2 Storage. Expect the plan to add the bucket and the lifecycle rule and nothing else.
2. **Raise the GitHub App permissions**: Actions and Checks to read and write, and accept them on each installation (see step 2).
3. **Apply D1 migration 0011** remotely with the `migrations apply` command from step 6, after its restore point.
4. **Deploy the Worker** (step 7).

## Email and the factory budget

The factory has one budget for all builds, with a weekly and a monthly limit. A Ledger Durable Object enforces it: builds reserve against the budget and wait when it is reached. Phil emails you when a build needs you, opens a PR or fails, and when a limit is reached. Email goes out through Cloudflare Email Service.

If you are upgrading from an earlier phase, do these before or with the deploy in step 7:

1. **Onboard the sending domain.** The `from` address must be on a domain enabled for Email Sending. For the default `phil@philagent.dev`:

   ```sh
   cd factory/worker
   npx wrangler email sending enable philagent.dev
   npx wrangler email sending list
   ```

   Enabling prints the DNS records (SPF, DKIM and a return path). Cloudflare adds them for you when the domain's DNS is on the same account. Wait until the domain is verified before expecting mail: `npx wrangler email sending list philagent.dev` shows its state, and `npx wrangler email sending settings philagent.dev` shows its settings (the dashboard's Email Service pages show the same). There is no Terraform step for this: the provider has a `cloudflare_email_sending_subdomain` resource, but it is not wired in here (it manages a subdomain of a zone, and `philagent.dev` is not the factory's zone), so onboarding stays a manual command. To send from another domain, onboard that domain the same way and set `vars.NOTIFY_FROM`.
2. **Set the address.** `NOTIFY_DEFAULT_EMAIL` is a Worker secret, not a var, so your address stays out of the repo and deploys don't wipe it (a deploy overwrites vars set in the dashboard, but never secrets). From `worker/`, run `npx wrangler secret put NOTIFY_DEFAULT_EMAIL` and paste the `notify_default_email` output (your Access login email); it takes effect at once. It is the address that gets the factory's emails until you set another one on the notifications screen. Skip it and no email goes out until you set an address on that screen. `vars.NOTIFY_FROM` (step 5 table) is the sending address. The `send_email` binding (`EMAIL`) is already declared. Without a verified domain, sends fail and Phil logs the failure; builds are not affected.
3. **Apply D1 migration 0008** (settings and notifications tables) on the remote database before the deploy, so the new Worker finds its tables. This is the same `migrations apply` command as step 6, which applies every pending migration including 0008. If you ran step 6 after pulling this change, it is already done; don't run it twice. Take step 6's restore point first. Without 0008 the Ledger can't start (it reads its settings from those tables), so every model call is "unavailable": nothing is spent, but builds, triage and chat can't make progress until the migration is applied.
4. **Deploy as usual** (step 7). The deploy adds the `Ledger` Durable Object (wrangler migration `v3`, SQLite-backed). It needs no separate command.
5. **Check the limits against this period's spend.** When the Ledger first starts it counts everything already spent this week and this month (from the recorded model calls), not only spend from the deploy on. Deploying mid-week or mid-month with the $5.00 and $25.00 defaults can therefore find a limit already reached, and work pauses at once. If this week's or month's spend is near the defaults, open `/settings/budget` straight after the deploy and raise the limits; anything paused in the meantime resumes once they are above spend.

Then open the two new screens in the web app:

- **`/settings/budget`:** set the weekly and monthly limits for the whole factory. Defaults are $5.00 a week and $25.00 a month, with alerts at 40, 60, 80 and 90 percent, in UTC (the week starts Monday 00:00). They're low on purpose; raise them here if builds start waiting for budget. When a limit is reached, a banner appears across the app and waiting builds say why they wait. They resume when budget frees (the next week or month, or a higher limit).
- **`/settings/notifications`:** the address Phil emails, and which events send mail. It starts from `NOTIFY_DEFAULT_EMAIL`.

**Optional backstop on the OpenRouter key.** The factory budget is enforced by Phil from recorded spend. As a second line of defence, set a weekly or monthly spend limit on the OpenRouter key itself (in the key's settings on openrouter.ai, a credit limit with a reset interval), a little above the factory's own limits. If Phil's accounting ever misses a call, OpenRouter stops it at the key. Keep the key's limit above the factory's, or the key will cut builds off before Phil can pause them cleanly.

## 8. Register a first project and verify

1. Open `https://<domain>`. Access asks you to log in with the allowed email.
2. Install the GitHub App on each project's `repo` (the app's Install App page). Without the installation Phil cannot read that repository's code in chat and says the app isn't installed.
3. Register a project in the web app: pick the GitHub repository (or Linear team) Phil should watch.
4. In that repository, create an issue and label it `phil`. Within a minute or two the item appears in the queue, and Phil comments on the issue or marks it ready.
5. Try a Linear issue the same way, and a `@phil` comment.

## Real-sandbox checks after the first deploy

The test suite (vitest) cannot run containers, so these were never verified against a real Cloudflare sandbox. Check them on the first runs.

1. **The agent is restricted.** The coding agent runs as the `agent` user. From inside a run it must not be able to write to `/usr/local/bin`, `/etc`, `/root`, `/opt/phil` (where Phil writes each round's prompt and script) or `/workspace/base.git` (Phil's own git copy).
2. **No exec channel for the agent.** Cloudflare's in-container exec channel (`sandbox-shim`, started per operation over `container.exec`) must not be reachable by the agent user: nothing should be listening inside the container.
3. **The process sweep works.** After a round, the sweep must see and kill every process owned by `agent`, and must not fail on processes the Cloudflare platform itself runs.
4. **Non-login root execs have a usable environment.** `bash -c` run as root (not a login shell) must get a working `PATH` and `HOME` on Cloudflare.
5. **Pushing works through the outbound handler.** A shallow clone pushed from Phil's bare copy must reach GitHub through the outbound handler (create-only branch, pinned commit). Pushing the same commit again must be a harmless no-op.
6. **The "budget reached" pause triggers.** Give a run a small budget and let it run out mid-round. The run must pause and ask for more budget, not fail. Phil decides this from the run's recorded spend and from the model calls it refused, not from Pi's error text.
7. **Snapshot size.** On a large repo (with `node_modules`), a snapshot between rounds must complete without running out of memory. Archives over 48 MB are skipped: the feed says "Snapshot skipped (repo too large)", and a lost sandbox then restarts its round from a fresh clone.
8. **Cost data.** AI Gateway and OpenRouter cost data for streamed calls must match what the handler records for the run.

## Known limits

- A repo whose install step creates nested git repositories (for example `composer --prefer-source`, or `pip -e git+...`) fails at review, by design.
- Agent edits inside existing submodule folders are not included in the pull request.
- Recovery after a lost sandbox happens between steps only, not in the middle of one.
- Linear's GitHub integration may move a ticket to Done when the pull request merges, because the branch name contains the ticket key. Phase 3 deals with this.
- A change that touches `.github/workflows/*` can't be pushed. GitHub rejects it unless the GitHub App has the **Workflows** permission, which this guide doesn't grant, so such a run fails at the push.
- Limits on what a build sends out through the outbound handler:
  - Its model calls must use the build model the round started with. A change to the build model in the project's settings applies from the next round.
  - Output is capped at 32,000 tokens a call, and a request body at 4 MiB.
  - Only text and tool content passes. An image, file or audio part (for example an image file the agent reads) is replaced with a short note saying it was left out. Only function tools pass: no server-side tools such as web search, and no `openrouter:` tools.
  - At most two calls run at once.
  - Each call holds an estimate of its cost against the run's budget until its real cost is recorded. A call that would take the run past its budget is refused (402), and the run pauses on its budget.
  - The estimate uses OpenRouter's published price for the model, from its public model list (`https://openrouter.ai/api/v1/models`, no key needed). Phil keeps the list in D1 (`price_list`, migration 0007) and fetches it again once a day. A model the list doesn't price, or no list at all, is estimated at a deliberately high fallback rate. Recorded spend is OpenRouter's reported cost for each call, not the estimate.
- Each poll of a running build reads at most 256 KiB of the coding agent's log for the live feed. Past 1 MiB of log, the feed's lines wait until the round ends. Feed lines over 2,000 characters are cut.
- When a step hits a passing error (the sandbox or the database), it is retried every 30 seconds, up to 20 times in a row. The feed says "Hit a problem, trying again (n/20)". After that the run fails.

## Troubleshooting

- **401 from `/webhooks/*`:** a signature check failed. The webhook secret in GitHub or Linear does not match the one in the Secrets Store (`github-webhook-secret`, `linear-webhook-secret`), or the Linear delivery is older than the allowed age (check your clock). Fix the secret in Terraform (`terraform apply`), then redeliver from the GitHub App's Advanced tab or by re-triggering in Linear. The Worker deliberately says nothing about why.
- **302 or 403 on `/webhooks/*`:** the Access bypass is missing. Check that the `Phil factory webhooks` application and its bypass policy exist (`terraform apply`), and that the path is `<domain>/webhooks`. The Worker never sees the request, so the signature check does not run.
- **403 from `/api/*` or the WebSocket:** either the Origin guard (state-changing requests must come from the same origin as the app, so use the app at `https://<domain>` and not another host or a script), or Access (wrong `ACCESS_AUD` or `ACCESS_TEAM_DOMAIN`, not logged in, or an email not in the policy).
- **"Ticket sync failed" on an item:** Phil could not post a comment, change the status or add a label on the ticket. The item shows the error from GitHub or Linear. Phil retries on its own (after 1, 5, 15 and 60 minutes, then hourly) and gives up after about a day; press **Retry sync** on the item to try again at once. Builds never wait on this. The usual causes are permissions: on GitHub, the app needs Issues read and write on the repository (check the installation accepted it); on Linear, the OAuth app must be allowed to comment and to change issue state and labels in the team, and the state or label it names must still exist.
- **Secrets are empty or "not found" at runtime:** the `store_id` or a `secret_name` in `wrangler.jsonc` differs from what Terraform created, or the secret's scope does not include `workers`.
- **Apply cannot find the Worker:** deploy first (step 7), then apply again.
- **Linear payload fields still to verify against a live delivery:** Phil's code assumes the app user ID arrives as `actor.id` with `actor.type` of `user` or `app`, and that Comment webhooks carry only `issueId` and `userId` (so the issue is looked up through the API). A mention of the app is recognised from `@phil` or `@<LINEAR_APP_HANDLE>` in the comment body (checked live), or from a node id in `data.bodyData` if Linear ever sends it. If Phil ignores a Linear mention, check that `LINEAR_APP_HANDLE` matches the app's current display name.
