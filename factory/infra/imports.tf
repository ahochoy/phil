# Adopt resources that already exist from the spikes, so apply does not recreate them.
# Once they are in state these blocks are inert and can stay.

import {
  to = cloudflare_ai_gateway.default
  id = "${var.account_id}/default"
}

import {
  to = cloudflare_secrets_store.default
  id = "${var.account_id}/${var.secrets_store_id}"
}
