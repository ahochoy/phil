output "d1_database_id" {
  description = "Goes in d1_databases[0].database_id in worker/wrangler.jsonc."
  value       = cloudflare_d1_database.factory.id
}

output "secrets_store_id" {
  description = "Goes in every store_id under secrets_store_secrets in worker/wrangler.jsonc."
  value       = var.secrets_store_id
}

output "ai_gateway_id" {
  description = "Goes in vars.AI_GATEWAY_ID in worker/wrangler.jsonc."
  value       = cloudflare_ai_gateway.default.id
}

output "access_aud" {
  description = "Goes in vars.ACCESS_AUD in worker/wrangler.jsonc."
  value       = cloudflare_zero_trust_access_application.factory.aud
}

output "notify_default_email" {
  description = "Set as the Worker secret NOTIFY_DEFAULT_EMAIL (wrangler secret put NOTIFY_DEFAULT_EMAIL)."
  value       = var.access_email
}
