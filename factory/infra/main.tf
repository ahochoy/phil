terraform {
  required_version = ">= 1.5.0"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "= 5.29.0"
    }
  }
}

# Authenticates through the CLOUDFLARE_API_TOKEN environment variable.
provider "cloudflare" {}

locals {
  worker_name = "phil-factory"
}

# ---------------------------------------------------------------------------
# D1
# ---------------------------------------------------------------------------

resource "cloudflare_d1_database" "factory" {
  account_id = var.account_id
  name       = "phil-factory"
}

# ---------------------------------------------------------------------------
# R2: files attached in the chat
# ---------------------------------------------------------------------------

# The name matches `bucket_name` in worker/wrangler.jsonc. The bucket must exist before the Worker deploys.
resource "cloudflare_r2_bucket" "attachments" {
  account_id = var.account_id
  name       = "phil-factory-attachments"
}

# Every object expires 180 days after it was written. An upload nobody sends is deleted sooner by the Worker.
resource "cloudflare_r2_bucket_lifecycle" "attachments" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.attachments.name

  rules = [{
    id      = "expire-after-180-days"
    enabled = true

    # An empty prefix covers every object.
    conditions = {
      prefix = ""
    }

    delete_objects_transition = {
      condition = {
        # 180 days, in seconds.
        max_age = 15552000
        type    = "Age"
      }
    }
  }]
}

# ---------------------------------------------------------------------------
# AI Gateway "default" (already exists; adopted through imports.tf)
# ---------------------------------------------------------------------------

resource "cloudflare_ai_gateway" "default" {
  account_id = var.account_id
  id         = "default"

  authentication = true
  collect_logs   = var.ai_gateway_log_payload

  # Caching and rate limiting stay off: Phil's calls are unique and low volume.
  cache_ttl                  = 0
  cache_invalidate_on_update = false
  rate_limiting_interval     = 0
  rate_limiting_limit        = 0

  # Adopted from the existing account: never destroy it from Terraform.
  lifecycle {
    prevent_destroy = true
  }
}

# ---------------------------------------------------------------------------
# Secrets Store
# ---------------------------------------------------------------------------

# The store itself is not managed here: there is one per account during the beta, and its
# ID comes in as var.secrets_store_id. Provider 5.29.0 fails every apply on an adopted store
# ("inconsistent result after apply" on `force`, even with ignore_changes), which blocks the
# secrets below. This block drops it from state without deleting it from the account.
removed {
  from = cloudflare_secrets_store.default

  lifecycle {
    destroy = false
  }
}

locals {
  # Secret name in the store (matches `secret_name` in worker/wrangler.jsonc) => value.
  secret_values = {
    "openrouter-api-key"     = var.openrouter_api_key
    "ai-gateway-token"       = var.ai_gateway_token
    "github-app-private-key" = var.github_app_private_key
    "github-webhook-secret"  = var.github_webhook_secret
    "linear-client-secret"   = var.linear_client_secret
    "linear-webhook-secret"  = var.linear_webhook_secret
  }
}

resource "cloudflare_secrets_store_secret" "factory" {
  # The names are not sensitive; the values are. Iterate over the names only.
  for_each = toset(keys(local.secret_values))

  account_id = var.account_id
  store_id   = var.secrets_store_id
  name       = each.key
  value      = local.secret_values[each.key]
  scopes     = ["workers"]
  comment    = "Phil factory"
}

# ---------------------------------------------------------------------------
# Zero Trust Access: the web app and API sit behind it
# ---------------------------------------------------------------------------

resource "cloudflare_zero_trust_access_policy" "operator" {
  account_id = var.account_id
  name       = "phil-factory operator"
  decision   = "allow"

  include = [{
    email = {
      email = var.access_email
    }
  }]
}

resource "cloudflare_zero_trust_access_application" "factory" {
  account_id = var.account_id
  name       = "Phil factory"
  type       = "self_hosted"
  domain     = var.hostname

  session_duration = var.access_session_duration

  # Strict SameSite, so a cross-site page cannot ride the session cookie.
  same_site_cookie_attribute = "strict"
  http_only_cookie_attribute = true

  policies = [{
    id         = cloudflare_zero_trust_access_policy.operator.id
    precedence = 1
  }]
}

# GitHub and Linear cannot log in to Access. Webhooks are authenticated by their
# HMAC signature in the Worker instead, so this more specific path bypasses Access.
resource "cloudflare_zero_trust_access_policy" "webhooks_bypass" {
  account_id = var.account_id
  name       = "phil-factory webhooks bypass"
  decision   = "bypass"

  include = [{
    everyone = {}
  }]
}

resource "cloudflare_zero_trust_access_application" "webhooks" {
  account_id = var.account_id
  name       = "Phil factory webhooks"
  type       = "self_hosted"
  domain     = "${var.hostname}/webhooks"

  # A bare path may match only exactly, and `/webhooks/*` does not cover `/webhooks` itself,
  # so cover both so that /webhooks/github and /webhooks/linear are certain to bypass Access.
  destinations = [
    { type = "public", uri = "${var.hostname}/webhooks" },
    { type = "public", uri = "${var.hostname}/webhooks/*" },
  ]

  policies = [{
    id         = cloudflare_zero_trust_access_policy.webhooks_bypass.id
    precedence = 1
  }]
}

# ---------------------------------------------------------------------------
# Worker custom domain
# ---------------------------------------------------------------------------

# The Worker is deployed by wrangler, not Terraform. If the first apply fails
# here because the Worker does not exist yet, deploy it (README step 7) and
# apply again.
resource "cloudflare_workers_custom_domain" "factory" {
  account_id = var.account_id
  zone_id    = var.zone_id
  hostname   = var.hostname
  service    = local.worker_name
}
