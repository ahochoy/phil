# Phil factory: infrastructure and setup guide

Follow these steps to deploy your own copy of the factory.

## What Phil does

Phil takes a ticket from GitHub or Linear and works out whether it is ready to build. Label an issue `phil` (or mention `@phil` in a comment) and Phil reads it, asks questions on the ticket when something is unclear or risky, and marks it ready when the goal is agreed. You watch the queue and chat with Phil in the web app. This is phase 1 (intake): Phil does not write code yet.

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
- A Cloudflare API token for Terraform, exported as `CLOUDFLARE_API_TOKEN`. Give it edit permission on: D1, Workers Scripts, Workers Routes (zone), Secrets Store, AI Gateway, and Access (Apps and Policies).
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
  - Contents: read (chat reads and searches the project's code with it)
- Subscribe to events: Issues, Issue comment.
- Where can this app be installed: only on your account, unless you know you need otherwise.

Then:

1. Create the app, and note the **App ID** (`GITHUB_APP_ID`) and the **slug** from the app's URL (`GITHUB_APP_SLUG`).
2. Generate a private key. GitHub downloads a `.pem` file. Its contents become `TF_VAR_github_app_private_key`. Keep the file out of the repo.
3. Install the app on the repositories Phil should watch (Install App, choose repositories).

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

None of these are secret, so committing them is fine. The secret names in `secrets_store_secrets` must stay as they are: they match what Terraform created.

## 6. Run the D1 migrations

```sh
cd factory/worker
npx wrangler d1 migrations apply phil-factory --remote
```

## 7. Build the web app and deploy

From `factory/`:

```sh
npm run build -w web
npx wrangler deploy -c worker/wrangler.jsonc
```

If step 4's apply stopped at the custom domain, run `terraform apply` once more in `factory/infra`.

## 8. Register a first project and verify

1. Open `https://<domain>`. Access asks you to log in with the allowed email.
2. Install the GitHub App on each project's `repo` (the app's Install App page). Without the installation Phil cannot read that repository's code in chat and says the app isn't installed.
3. Register a project in the web app: pick the GitHub repository (or Linear team) Phil should watch.
4. In that repository, create an issue and label it `phil`. Within a minute or two the item appears in the queue, and Phil comments on the issue or marks it ready.
5. Try a Linear issue the same way, and a `@phil` comment.

## Troubleshooting

- **401 from `/webhooks/*`:** a signature check failed. The webhook secret in GitHub or Linear does not match the one in the Secrets Store (`github-webhook-secret`, `linear-webhook-secret`), or the Linear delivery is older than the allowed age (check your clock). Fix the secret in Terraform (`terraform apply`), then redeliver from the GitHub App's Advanced tab or by re-triggering in Linear. The Worker deliberately says nothing about why.
- **302 or 403 on `/webhooks/*`:** the Access bypass is missing. Check that the `Phil factory webhooks` application and its bypass policy exist (`terraform apply`), and that the path is `<domain>/webhooks`. The Worker never sees the request, so the signature check does not run.
- **403 from `/api/*` or the WebSocket:** either the Origin guard (state-changing requests must come from the same origin as the app, so use the app at `https://<domain>` and not another host or a script), or Access (wrong `ACCESS_AUD` or `ACCESS_TEAM_DOMAIN`, not logged in, or an email not in the policy).
- **Secrets are empty or "not found" at runtime:** the `store_id` or a `secret_name` in `wrangler.jsonc` differs from what Terraform created, or the secret's scope does not include `workers`.
- **Apply cannot find the Worker:** deploy first (step 7), then apply again.
- **Linear payload fields still to verify against a live delivery:** Phil's code assumes the app user ID arrives as `actor.id` with `actor.type` of `user` or `app`, and that Comment webhooks carry only `issueId` and `userId` (so the issue is looked up through the API). A mention of the app is recognised from `@phil` or `@<LINEAR_APP_HANDLE>` in the comment body (checked live), or from a node id in `data.bodyData` if Linear ever sends it. If Phil ignores a Linear mention, check that `LINEAR_APP_HANDLE` matches the app's current display name.
