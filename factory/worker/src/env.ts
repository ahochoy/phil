import type { Ledger } from "./budget/ledger";
import type { ProjectAgent } from "./project-agent";
import type { RunAgent } from "./run/run-agent";
import type { CodeSandbox } from "./run/sandbox";

export type Env = AppEnv;

interface AppEnv {
  DB: D1Database;
  // Files attached in the chat, under `<project id>/<attachment id>`.
  ATTACHMENTS: R2Bucket;
  PROJECT_AGENT: DurableObjectNamespace<ProjectAgent>;
  RUN_AGENT: DurableObjectNamespace<RunAgent>;
  CODE_SANDBOX: DurableObjectNamespace<CodeSandbox>;
  // The factory budget's one keeper (instance "factory").
  LEDGER: DurableObjectNamespace<Ledger>;
  OPENROUTER_KEY: SecretsStoreSecret;
  AI_GATEWAY_TOKEN: SecretsStoreSecret;
  GITHUB_APP_PRIVATE_KEY: SecretsStoreSecret;
  GITHUB_WEBHOOK_SECRET: SecretsStoreSecret;
  LINEAR_CLIENT_SECRET: SecretsStoreSecret;
  LINEAR_WEBHOOK_SECRET: SecretsStoreSecret;
  ACCOUNT_ID: string;
  AI_GATEWAY_ID: string;
  GITHUB_APP_ID: string;
  GITHUB_APP_SLUG: string;
  LINEAR_CLIENT_ID: string;
  LINEAR_APP_USER_ID: string;
  // The app user's display name, the handle Linear writes for a mention of the app (`@<handle>`).
  LINEAR_APP_HANDLE: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  // Cloudflare Email Service binding (send_email), used by the notifier.
  EMAIL: SendEmail;
  // Where alerts go until someone saves another address in Settings; a secret, so it may be unset,
  // which (like empty) means no emails.
  NOTIFY_DEFAULT_EMAIL?: string;
  NOTIFY_FROM: string;
}

// Types `env` imported from "cloudflare:workers" (used by tests).
declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {}
  }
}
