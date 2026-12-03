import type { Env } from "../env";
import { installationToken } from "../tickets/github";

/**
 * The sandbox's outbound boundary. The code container runs with no internet of its own; every request
 * it makes arrives here. Git to the run's own repo gets the installation token, the project's package
 * registries pass through without credentials, and model calls are forwarded with the real key only
 * for the current round's token and only while the run has budget. Everything else is refused. No
 * secret ever goes back to the container, in a header or in an error body.
 */
export type OutboundCtx = {
  runId: string;
  // `owner/repo`.
  repo: string;
  // Registry hosts (from registryHosts(project)), matched exactly.
  registries: string[];
  // The token Pi holds as its "API key" for the current round; null outside a round.
  roundToken: string | null;
  budgetLeftUsd: () => Promise<number>;
  recordAgentCall: (u: AgentCallUsage) => Promise<void>;
  waitUntil: (p: Promise<unknown>) => void;
};

export type AgentCallUsage = {
  model: string;
  // Includes cached input tokens (the OpenAI convention, as the factory's model client counts them).
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
};

const OPENROUTER_HOST = "openrouter.ai";
const MODEL_PATHS = ["/api/v1/messages", "/api/v1/chat/completions"];
// Git smart-HTTP endpoints, for `/<owner>/<repo>[.git]/...`.
const GIT_PATH = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(?:info\/refs|git-upload-pack|git-receive-pack)$/;
// Archive downloads: `/<owner>/<repo>/<kind>/<ref...>`.
const CODELOAD_PATH = /^\/([^/]+)\/([^/]+)\/.+$/;

export async function handleOutbound(request: Request, ctx: OutboundCtx, env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  // Only plain https on the default port, with no credentials in the URL.
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return refuse(url.hostname);
  const host = url.hostname;

  if (host === "github.com" || host === "codeload.github.com") {
    if (!isOwnRepo(url, ctx.repo) || (request.method !== "GET" && request.method !== "POST")) return refuse(host);
    let token: string;
    try {
      token = await installationToken(env, ctx.repo, fetchImpl);
    } catch (cause) {
      console.error({ event: "sandbox.git.token_failed", run: ctx.runId, error: cause instanceof Error ? cause.name : "unknown" });
      return text("could not get a GitHub token for this repo\n", 502);
    }
    const headers = withoutCredentials(request.headers);
    headers.set("Authorization", `Basic ${btoa(`x-access-token:${token}`)}`);
    // Manual redirects, so the token is never replayed to wherever a redirect points.
    return fetchImpl(new Request(url, { method: request.method, headers, body: request.body, redirect: "manual" }));
  }

  if (ctx.registries.includes(host)) {
    return fetchImpl(new Request(url, { method: request.method, headers: withoutCredentials(request.headers), body: request.body }));
  }

  if (host === OPENROUTER_HOST) return modelCall(request, url, ctx, env, fetchImpl);

  return refuse(host);
}

function isOwnRepo(url: URL, repo: string): boolean {
  const match = (url.hostname === "github.com" ? GIT_PATH : CODELOAD_PATH).exec(url.pathname);
  if (!match) return false;
  return `${match[1]}/${match[2]}`.toLowerCase() === repo.toLowerCase();
}

async function modelCall(request: Request, url: URL, ctx: OutboundCtx, env: Env, fetchImpl: typeof fetch): Promise<Response> {
  if (request.method !== "POST" || !MODEL_PATHS.includes(url.pathname)) return refuse(url.hostname);

  const presented = bearer(request.headers.get("authorization")) ?? request.headers.get("x-api-key") ?? "";
  if (!ctx.roundToken || !(await sameToken(presented, ctx.roundToken))) {
    console.log({ event: "sandbox.model.denied", run: ctx.runId, reason: "no round token" });
    return text("no model access outside a round\n", 401);
  }
  if ((await ctx.budgetLeftUsd()) <= 0) {
    return Response.json({ error: { message: "Budget reached" } }, { status: 402 });
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(await request.text());
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    body = parsed as Record<string, unknown>;
  } catch {
    return text("model request body must be a JSON object\n", 400);
  }
  const model = typeof body.model === "string" ? body.model : "unknown";
  body.usage = { include: true };

  const headers = new Headers(request.headers);
  // Gateway controls belong to the Worker alone: the container must not set its own cost, metadata,
  // caching or logging (cf-aig-custom-cost, cf-aig-collect-log-payload...).
  for (const name of [...headers.keys()]) if (name.startsWith("cf-")) headers.delete(name);
  for (const name of ["x-api-key", "authorization", "proxy-authorization", "cookie", "content-length"]) headers.delete(name);
  headers.set("content-type", "application/json");
  headers.set("Authorization", `Bearer ${await env.OPENROUTER_KEY.get()}`);
  headers.set("cf-aig-authorization", `Bearer ${await env.AI_GATEWAY_TOKEN.get()}`);
  headers.set("cf-aig-metadata", JSON.stringify({ run: ctx.runId, from: "sandbox" }));
  // https://openrouter.ai/api/v1/... -> https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/openrouter/v1/...
  const target = `https://gateway.ai.cloudflare.com/v1/${env.ACCOUNT_ID}/${env.AI_GATEWAY_ID}/openrouter${url.pathname.replace(/^\/api/, "")}${url.search}`;

  let response: Response;
  try {
    response = await fetchImpl(new Request(target, { method: "POST", headers, body: JSON.stringify(body), redirect: "manual" }));
  } catch (cause) {
    console.error({ event: "sandbox.model.failed", run: ctx.runId, error: cause instanceof Error ? cause.name : "unknown" });
    return text("model call failed\n", 502);
  }
  if (!response.ok || !response.body) return response;

  // One branch goes to the client untouched; the other is scanned for usage after the fact.
  const [toClient, toScan] = response.body.tee();
  const isStream = (response.headers.get("content-type") ?? "").includes("text/event-stream");
  ctx.waitUntil(
    (isStream ? usageFromStream(toScan) : usageFromJson(toScan))
      .then((usage) => (usage ? ctx.recordAgentCall({ model, ...usage }) : undefined))
      .catch((cause) => console.error({ event: "sandbox.model.usage_failed", run: ctx.runId, error: cause instanceof Error ? cause.message : String(cause) })),
  );
  return new Response(toClient, response);
}

/** Compares in constant time for equal lengths (a length mismatch is refused straight away). */
async function sameToken(presented: string, granted: string): Promise<boolean> {
  const a = new TextEncoder().encode(presented);
  const b = new TextEncoder().encode(granted);
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

function bearer(header: string | null): string | undefined {
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
}

function withoutCredentials(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of ["authorization", "proxy-authorization", "cookie"]) headers.delete(name);
  return headers;
}

function refuse(host: string): Response {
  console.log({ event: "sandbox.outbound.denied", host });
  return text(`${host} is not allowed\n`, 403);
}

function text(body: string, status: number): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain" } });
}

// ---------- usage ----------

type Tally = Omit<AgentCallUsage, "model"> & { seen: boolean };

const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/**
 * Folds one usage object into the tally; later values win, as a stream's final usage is the total.
 * OpenAI-style (prompt_tokens, including cached) and Anthropic-style (input_tokens, excluding cache)
 * are both read; input is stored including cached tokens.
 */
function applyUsage(tally: Tally, usage: unknown): void {
  if (!usage || typeof usage !== "object") return;
  const u = usage as Record<string, unknown>;
  const details = (u.prompt_tokens_details ?? {}) as Record<string, unknown>;
  if (num(u.prompt_tokens) !== undefined || num(u.completion_tokens) !== undefined) {
    tally.seen = true;
    tally.inputTokens = num(u.prompt_tokens) ?? tally.inputTokens;
    tally.outputTokens = num(u.completion_tokens) ?? tally.outputTokens;
    tally.cacheReadTokens = num(details.cached_tokens) ?? tally.cacheReadTokens;
    tally.cacheWriteTokens = num(details.cache_write_tokens) ?? tally.cacheWriteTokens;
  } else if (num(u.input_tokens) !== undefined || num(u.output_tokens) !== undefined) {
    tally.seen = true;
    const cacheRead = num(u.cache_read_input_tokens);
    const cacheWrite = num(u.cache_creation_input_tokens);
    if (cacheRead !== undefined) tally.cacheReadTokens = cacheRead;
    if (cacheWrite !== undefined) tally.cacheWriteTokens = cacheWrite;
    const input = num(u.input_tokens);
    if (input !== undefined) tally.inputTokens = input + tally.cacheReadTokens + tally.cacheWriteTokens;
    tally.outputTokens = num(u.output_tokens) ?? tally.outputTokens;
  }
  const cost = num(u.cost);
  if (cost !== undefined) {
    tally.seen = true;
    tally.costUsd = cost;
  }
}

function applyEvent(tally: Tally, event: unknown): void {
  if (!event || typeof event !== "object") return;
  const e = event as Record<string, unknown>;
  // Anthropic message_start carries usage on the message; everything else carries it at the top.
  if (e.type === "message_start" && e.message && typeof e.message === "object") applyUsage(tally, (e.message as Record<string, unknown>).usage);
  applyUsage(tally, e.usage);
}

function result(tally: Tally): Omit<AgentCallUsage, "model"> | null {
  if (!tally.seen) return null;
  const { seen: _, ...usage } = tally;
  return usage;
}

const emptyTally = (): Tally => ({ seen: false, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 });

async function usageFromJson(stream: ReadableStream<Uint8Array>): Promise<Omit<AgentCallUsage, "model"> | null> {
  const tally = emptyTally();
  try {
    applyEvent(tally, JSON.parse(await new Response(stream).text()));
  } catch {
    return null;
  }
  return result(tally);
}

/** Reads SSE line by line, keeping only the unfinished line in memory. */
async function usageFromStream(stream: ReadableStream<Uint8Array>): Promise<Omit<AgentCallUsage, "model"> | null> {
  const tally = emptyTally();
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let pending = "";
  const line = (raw: string) => {
    const trimmed = raw.replace(/\r$/, "");
    if (!trimmed.startsWith("data:")) return;
    const data = trimmed.slice("data:".length).trim();
    if (!data || data === "[DONE]" || !data.includes("usage")) return;
    try {
      applyEvent(tally, JSON.parse(data));
    } catch {
      // A data line that isn't JSON carries no usage.
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const l of lines) line(l);
  }
  pending += decoder.decode();
  if (pending) line(pending);
  return result(tally);
}
