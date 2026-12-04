import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { type AIMessage, AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import { ChatOpenAI } from "@langchain/openai";
import type { ProjectSettings, Step } from "../db/repo";
import { d1Sql } from "../db/sql";
import type { Env } from "../env";
import { FALLBACK_PRICE, cachedPrice, warmPrices } from "./prices";

export const DEFAULT_MODELS: Record<Step, string> = {
  converse: "anthropic/claude-sonnet-5.5",
  readiness: "anthropic/claude-sonnet-5.5",
  triage: "anthropic/claude-haiku-5.5",
  classify_mention: "anthropic/claude-haiku-5.5",
  match_ticket: "anthropic/claude-haiku-5.5",
  plan: "anthropic/claude-sonnet-5.5",
  build: "anthropic/claude-sonnet-5.5",
  review: "anthropic/claude-sonnet-5.5",
  review_strong: "anthropic/claude-opus-5.5",
};

const MODEL_TIMEOUT_MS = 90_000;
const MODEL_MAX_RETRIES = 2;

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
  // The stored price list, for costing a response that reports no cost (usageFrom); no network here.
  const [openRouterKey, gatewayToken] = await Promise.all([
    env.OPENROUTER_KEY.get(),
    env.AI_GATEWAY_TOKEN.get(),
    env.DB ? warmPrices(d1Sql(env.DB)) : Promise.resolve(),
  ]);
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
    // Asks OpenRouter to return usage.cost on every response, and to route only to providers that
    // support every parameter sent (the judge's JSON-schema response_format in particular).
    modelKwargs: { usage: { include: true }, provider: { require_parameters: true } },
    // A hung call would hold the project's serial chain (chat and webhooks), so each call is bounded:
    // 90 s per attempt, and at most 2 retries (LangChain's default is 6, with backoff).
    timeout: MODEL_TIMEOUT_MS,
    maxRetries: MODEL_MAX_RETRIES,
  });
}

/**
 * An error's message, plus the provider's own reason when OpenRouter supplies one. OpenRouter answers
 * a provider failure with a bare "Provider returned error" and keeps the provider's body in
 * error.metadata.raw; without it, a 400 can't be diagnosed. The raw body carries no key.
 */
export function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const body = (err as { error?: { metadata?: { raw?: unknown; provider_name?: unknown } } } | null)?.error;
  const raw = body?.metadata?.raw;
  if (typeof raw !== "string" || raw === "") return message;
  const provider = typeof body?.metadata?.provider_name === "string" ? `${body.metadata.provider_name}: ` : "";
  return `${message} (${provider}${raw})`;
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
// cost was reported, it is computed from OpenRouter's price list as loaded in this isolate
// (prices.ts), or FALLBACK_PRICE (on the high side) for a model the list doesn't have.
export function usageFrom(message: Pick<AIMessage | AIMessageChunk, "usage_metadata" | "response_metadata">): Usage {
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
    const price = cachedPrice(model) ?? FALLBACK_PRICE;
    // inputTokens (OpenAI format) already includes the cached tokens, so charge those at their own rates.
    const uncachedInput = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
    costUsd = uncachedInput * price.in + cacheReadTokens * price.cacheRead + cacheWriteTokens * price.cacheWrite + outputTokens * price.out;
  }

  const usage: Usage = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd };
  const logId = responseMeta.gatewayLogId;
  if (typeof logId === "string") usage.gatewayLogId = logId;
  return usage;
}

/**
 * Streams a plain-text reply, passing each token to onToken, and returns the whole text with its
 * usage. ChatOpenAI asks for usage in the stream (stream_options.include_usage); it arrives on the
 * last chunk, so the usage is read off all the chunks merged. Throws if the stream fails part way.
 */
export async function streamReply(
  model: BaseChatModel,
  messages: BaseMessage[],
  onToken: (token: string) => void,
): Promise<{ text: string; usage: Usage }> {
  let merged: AIMessageChunk | undefined;
  let text = "";
  for await (const chunk of await model.stream(messages)) {
    const token = typeof chunk.content === "string" ? chunk.content : chunk.text;
    if (token) {
      text += token;
      onToken(token);
    }
    merged = merged ? merged.concat(chunk) : chunk;
  }
  return { text, usage: merged ? usageFrom(merged) : usageFrom(new AIMessageChunk({ content: "" })) };
}
