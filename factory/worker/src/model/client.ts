import type { AIMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import type { ProjectSettings, Step } from "../db/repo";
import type { Env } from "../env";
import { PRICES } from "./prices";

export const DEFAULT_MODELS: Record<Step, string> = {
  converse: "anthropic/claude-sonnet-5.5",
  readiness: "anthropic/claude-sonnet-5.5",
  triage: "anthropic/claude-haiku-5.5",
  classify_mention: "anthropic/claude-haiku-5.5",
  match_ticket: "anthropic/claude-haiku-5.5",
};

export function modelFor(step: Step, settings: ProjectSettings): string {
  return settings.models?.[step] ?? DEFAULT_MODELS[step];
}

// ChatOpenAI pointed at AI Gateway's OpenRouter route. The OpenRouter key is the client's apiKey (it
// goes out as the Authorization bearer); the gateway token rides in cf-aig-authorization. Nothing here
// logs a header value or a key.
export async function makeChatModel(
  env: Env,
  opts: { step: Step; model: string; tag: { item?: string; chat?: string }; logPayloads?: boolean },
): Promise<ChatOpenAI> {
  const [openRouterKey, gatewayToken] = await Promise.all([env.OPENROUTER_KEY.get(), env.AI_GATEWAY_TOKEN.get()]);
  const defaultHeaders: Record<string, string> = {
    "cf-aig-authorization": `Bearer ${gatewayToken}`,
    "cf-aig-metadata": JSON.stringify({ ...opts.tag, step: opts.step }),
  };
  if (opts.logPayloads === false) defaultHeaders["cf-aig-collect-log-payload"] = "false";
  return new ChatOpenAI({
    model: opts.model,
    apiKey: openRouterKey,
    configuration: {
      baseURL: `https://gateway.ai.cloudflare.com/v1/${env.ACCOUNT_ID}/${env.AI_GATEWAY_ID}/openrouter/v1`,
      defaultHeaders,
    },
    // Asks OpenRouter to return usage.cost on every response.
    modelKwargs: { usage: { include: true } },
  });
}

export type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  gatewayLogId?: string;
};

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// Reads tokens and cost off a response message. Token counts come from usage_metadata; OpenRouter's
// reported cost is looked up in the raw usage object LangChain keeps on response_metadata. When no
// cost was reported, it is computed from PRICES (zero for a model with no price entry).
export function usageFrom(message: AIMessage): Usage {
  const meta = message.usage_metadata;
  const inputTokens = meta?.input_tokens ?? 0;
  const outputTokens = meta?.output_tokens ?? 0;
  const cacheReadTokens = meta?.input_token_details?.cache_read ?? 0;
  const cacheWriteTokens = meta?.input_token_details?.cache_creation ?? 0;

  const responseMeta = (message.response_metadata ?? {}) as Record<string, unknown>;
  const rawUsage = (responseMeta.usage ?? responseMeta.tokenUsage) as Record<string, unknown> | undefined;
  let costUsd = asNumber(rawUsage?.cost) ?? asNumber(responseMeta.cost);
  if (costUsd === undefined) {
    const model = String(responseMeta.model_name ?? responseMeta.model ?? "");
    const price = PRICES[model];
    // inputTokens (OpenAI format) already includes the cached tokens, so charge those at their own rates.
    const uncachedInput = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
    costUsd = price
      ? uncachedInput * price.in + cacheReadTokens * price.cacheRead + cacheWriteTokens * price.cacheWrite + outputTokens * price.out
      : 0;
  }

  const usage: Usage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd };
  const logId = responseMeta.gatewayLogId;
  if (typeof logId === "string") usage.gatewayLogId = logId;
  return usage;
}
