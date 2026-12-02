import type { ProjectAgent } from "./project-agent";

export type Env = AppEnv;

interface AppEnv {
  DB: D1Database;
  PROJECT_AGENT: DurableObjectNamespace<ProjectAgent>;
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
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
}

// Types `env` imported from "cloudflare:workers" (used by tests).
declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {}
  }
}
