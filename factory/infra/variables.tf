variable "account_id" {
  type        = string
  description = "Cloudflare account ID."
}

variable "zone_id" {
  type        = string
  description = "ID of the zone that contains the factory hostname."
}

variable "hostname" {
  type        = string
  description = "Hostname the factory is served on, for example phil.example.com. Must be inside the zone."
}

variable "access_email" {
  type        = string
  description = "The one email address the Access policy allows."
}

variable "access_session_duration" {
  type        = string
  description = "How long an Access login lasts."
  default     = "24h"
}

variable "ai_gateway_log_payload" {
  type        = bool
  description = "Whether the AI Gateway stores request and response payloads (collect_logs). Payloads contain ticket text and code context."
  default     = false
}

variable "secrets_store_id" {
  type        = string
  description = "ID of the account's existing secrets store (`npx wrangler secrets-store store list --remote`). Used only to import it."
}

# Secret values. Supply them as TF_VAR_* environment variables; never write them in a file.

variable "openrouter_api_key" {
  type      = string
  sensitive = true
}

variable "ai_gateway_token" {
  type      = string
  sensitive = true
}

variable "github_app_private_key" {
  type      = string
  sensitive = true
}

variable "github_webhook_secret" {
  type      = string
  sensitive = true
}

variable "linear_client_secret" {
  type      = string
  sensitive = true
}

variable "linear_webhook_secret" {
  type      = string
  sensitive = true
}
