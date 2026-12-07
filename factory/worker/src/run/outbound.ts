import type { Env } from "../env";
import { FALLBACK_PRICE, type Price } from "../model/prices";
import { installationToken } from "../tickets/github";

/**
 * The sandbox's outbound boundary. The code container runs with no internet of its own; every request
 * it makes arrives here. Git to the run's own repo gets the installation token (a build's push only
 * creates the run's branch; a revision's only moves its PR's branch from the commit it cloned to the
 * reviewed one), the project's package registries pass through read-only without credentials, and
 * model calls are forwarded with the real key only for the current round's token and only while the
 * run has budget. Everything else is refused. No secret ever goes back to the container, in a header
 * or in an error body.
 *
 * Model calls are bounded so the spend can't run far past the budget: only the run's build model,
 * max_tokens capped (MAX_OUTPUT_TOKENS), no OpenRouter routing, at most MAX_MODEL_CALLS_IN_FLIGHT at
 * once, and each call reserves its worst-case output cost with the run agent before it goes out, so
 * spend plus reservations at or over the budget refuses the next call.
 */
export type OutboundCtx = {
  runId: string;
  // `owner/repo`.
  repo: string;
  // Registry hosts (from registryHosts(project)), matched exactly.
  registries: string[];
  // The token Pi holds as its "API key" for the current round; null outside a round.
  roundToken: string | null;
  // The one branch the sandbox may push (`refs/heads/<pushBranch>`); null forbids pushing.
  pushBranch: string | null;
  // The one commit that branch may be pushed to (the reviewed commit); null forbids pushing.
  pushSha: string | null;
  // A revision's: the commit the branch must be at for the push to update it (the PR's head it cloned),
  // never a create. Null for a build: the push may only create the branch.
  pushFrom: string | null;
  // The run's build model: the only model a call may name.
  buildModel: string;
  // A model's price per token (OpenRouter's list; FALLBACK_PRICE for a model it doesn't list).
  priceOf: (model: string) => Promise<Price>;
  // Holds `estimateUsd` for one call against the run's budget, then the factory's (the Ledger); refused
  // when too many calls are in flight, spend plus what is already held reaches the run's budget, the
  // Ledger refuses, or the Ledger can't be reached.
  reserveModelCall: (estimateUsd: number) => Promise<ModelCallReservation>;
  // Lets go of a reservation whose call failed (nothing to record).
  releaseModelCall: (reservation: string) => Promise<void>;
  // Records a call's spend and lets go of its reservation.
  recordAgentCall: (u: AgentCallUsage, reservation: string) => Promise<void>;
  waitUntil: (p: Promise<unknown>) => void;
};

/**
 * A model call's hold, or why it was refused: too many in flight (busy), the run's budget, the
 * factory's budget (the Ledger refused), or the Ledger couldn't be reached (unavailable: retryable,
 * never a budget stop).
 */
export type ModelCallReservation = { ok: true; id: string } | { ok: false; reason: "busy" | "budget" | "factory_budget" | "unavailable" };

// A model call's max_tokens (and max_completion_tokens) is clamped to this, and set to it when missing.
export const MAX_OUTPUT_TOKENS = 32_000;
// Model calls one run may have in flight at once.
export const MAX_MODEL_CALLS_IN_FLIGHT = 2;
// A model request body larger than this is refused (413): it bounds the input a call can be billed for.
export const MAX_MODEL_BODY_BYTES = 4 * 1024 * 1024;
// For the reservation: a request body's bytes per input token. Low on purpose (text runs about 4), so
// the count of tokens errs high.
const BYTES_PER_INPUT_TOKEN = 2;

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
const GIT_PATH = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;
// Archive downloads: `/<owner>/<repo>/<kind>/<ref...>`.
const CODELOAD_PATH = /^\/([^/]+)\/([^/]+)\/.+$/;
const MAX_REGISTRY_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function handleOutbound(request: Request, ctx: OutboundCtx, env: Env, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  if (!isPlainHttps(url)) return refuse(url.hostname);
  const host = url.hostname;

  if (host === "github.com" || host === "codeload.github.com") return gitCall(request, url, ctx, env, fetchImpl);
  if (ctx.registries.includes(host)) return registryCall(request, url, ctx, fetchImpl);
  if (host === OPENROUTER_HOST) return modelCall(request, url, ctx, env, fetchImpl);
  return refuse(host);
}

/** Only plain https on the default port, with no credentials in the URL. */
function isPlainHttps(url: URL): boolean {
  return url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "";
}

// ---------- git ----------

async function gitCall(request: Request, url: URL, ctx: OutboundCtx, env: Env, fetchImpl: typeof fetch): Promise<Response> {
  const host = url.hostname;
  if (request.method !== "GET" && request.method !== "POST") return refuse(host);
  let endpoint: string | null = null;
  if (host === "github.com") {
    const match = GIT_PATH.exec(url.pathname);
    if (!match || !sameRepo(match[1], match[2], ctx.repo)) return refuse(host);
    endpoint = match[3];
  } else {
    const match = CODELOAD_PATH.exec(url.pathname);
    if (!match || !sameRepo(match[1], match[2], ctx.repo)) return refuse(host);
  }

  const headers = withoutCredentials(request.headers);
  let body: ReadableStream<Uint8Array> | null = request.body;
  const pushing = endpoint === "git-receive-pack" || (endpoint === "info/refs" && url.searchParams.get("service") === "git-receive-pack");
  if (pushing) {
    if (!ctx.pushBranch || !ctx.pushSha) return text("push is not allowed in this run\n", 403);
    if (endpoint === "git-receive-pack") {
      if (request.method !== "POST" || !body) return text("push refused\n", 403);
      const encoding = (headers.get("content-encoding") ?? "identity").toLowerCase();
      if (encoding === "gzip") body = body.pipeThrough(new DecompressionStream("gzip")).pipeThrough(byteCap(MAX_INFLATED_PUSH_BYTES));
      else if (encoding !== "identity") return text("push refused\n", 403);
      headers.delete("content-encoding");
      headers.delete("content-length");
      let checked: ReadableStream<Uint8Array> | null;
      try {
        checked = await checkPush(body, ctx.pushBranch, ctx.pushSha, ctx.pushFrom);
      } catch (cause) {
        console.log({ event: "sandbox.git.push_unreadable", run: ctx.runId, error: errorName(cause) });
        return text("push body could not be read\n", 400);
      }
      if (!checked) {
        console.log({ event: "sandbox.git.push_denied", run: ctx.runId });
        const allowed =
          ctx.pushFrom === null
            ? `creating refs/heads/${ctx.pushBranch} at the reviewed commit`
            : `moving refs/heads/${ctx.pushBranch} from the cloned commit to the reviewed commit`;
        return text(`push refused: only ${allowed} is allowed\n`, 403);
      }
      body = checked;
    }
  }

  let token: string;
  try {
    token = await installationToken(env, ctx.repo, fetchImpl);
  } catch (cause) {
    console.error({ event: "sandbox.git.token_failed", run: ctx.runId, error: errorName(cause) });
    return text("could not get a GitHub token for this repo\n", 502);
  }
  headers.set("Authorization", `Basic ${btoa(`x-access-token:${token}`)}`);
  try {
    // Manual redirects, so the token is never replayed to wherever a redirect points.
    return await fetchImpl(new Request(url, { method: request.method, headers, body, redirect: "manual" }));
  } catch (cause) {
    // E.g. a push body that failed part way (bad gzip, over the inflate cap).
    console.error({ event: "sandbox.git.failed", run: ctx.runId, error: errorName(cause) });
    return text("git request failed\n", 502);
  }
}

// Decompressed size cap for a gzip push body; a body that inflates past it is aborted.
const MAX_INFLATED_PUSH_BYTES = 64 * 1024 * 1024;

/** Passes bytes through until `max` have gone by, then errors the stream. */
function byteCap(max: number): TransformStream<Uint8Array, Uint8Array> {
  let seen = 0;
  return new TransformStream({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > max) controller.error(new RangeError("push body too large"));
      else controller.enqueue(chunk);
    },
  });
}

function sameRepo(owner: string, name: string, repo: string): boolean {
  return `${owner}/${name}`.toLowerCase() === repo.toLowerCase();
}

const MAX_PUSH_PREFIX = 64 * 1024;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID = /^0+$/;

/**
 * Reads the receive-pack command list (pkt-lines up to the first flush-pkt) and allows exactly one
 * command on `refs/heads/<branch>` with new oid `sha`: with `from` null, creating it (old oid all zeros);
 * with `from` set, updating it from exactly `from` (never a create or a delete). GitHub itself refuses an
 * update whose old oid isn't the branch's tip, so a branch that moved since the clone isn't overwritten.
 * `shallow <oid>` lines before it (pushes from a shallow clone) are allowed. Returns the body to forward
 * (the buffered prefix, then the rest of the stream unchanged), or null to refuse.
 */
async function checkPush(body: ReadableStream<Uint8Array>, branch: string, sha: string, from: string | null): Promise<ReadableStream<Uint8Array> | null> {
  const reader = body.getReader();
  let buffer = new Uint8Array(0);
  let lines: string[] | null = null;
  for (;;) {
    const parsed = parsePktLines(buffer);
    if (parsed === "bad") break;
    if (parsed !== "more") {
      lines = parsed;
      break;
    }
    if (buffer.byteLength >= MAX_PUSH_PREFIX) break;
    const { done, value } = await reader.read();
    if (done) break;
    const next = new Uint8Array(buffer.byteLength + value.byteLength);
    next.set(buffer);
    next.set(value, buffer.byteLength);
    buffer = next;
  }
  if (!lines || !allowedCommands(lines, branch, sha, from)) {
    await reader.cancel().catch(() => {});
    return null;
  }
  const prefix = buffer;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(prefix);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** The pkt-line payloads before the first flush-pkt, "more" if the buffer ends first, "bad" if malformed. */
function parsePktLines(buffer: Uint8Array): string[] | "more" | "bad" {
  const decoder = new TextDecoder();
  const lines: string[] = [];
  let pos = 0;
  for (;;) {
    if (pos + 4 > buffer.byteLength) return "more";
    const head = decoder.decode(buffer.subarray(pos, pos + 4));
    if (!/^[0-9a-f]{4}$/i.test(head)) return "bad";
    const length = parseInt(head, 16);
    // The whole command list, flush included, must fit in MAX_PUSH_PREFIX however it was chunked.
    if (length === 0) return pos + 4 > MAX_PUSH_PREFIX ? "bad" : lines;
    // 0001-0003 are protocol-v2 delimiters / invalid here.
    if (length < 4) return "bad";
    if (pos + length > MAX_PUSH_PREFIX) return "bad";
    if (pos + length > buffer.byteLength) return "more";
    lines.push(decoder.decode(buffer.subarray(pos + 4, pos + length)));
    pos += length;
  }
}

function allowedCommands(lines: string[], branch: string, sha: string, from: string | null): boolean {
  const cleaned = lines.map((line) => line.replace(/\n$/, ""));
  let i = 0;
  while (i < cleaned.length && /^shallow [0-9a-f]{40,64}$/.test(cleaned[i])) i++;
  const commands = cleaned.slice(i);
  if (commands.length !== 1) return false;
  // The first command may carry `\0capabilities`.
  const [command] = commands[0].split("\0");
  const parts = command.split(" ");
  if (parts.length !== 3) return false;
  const [oldOid, newOid, ref] = parts;
  // A build creates the branch; a revision moves it from the recorded commit, which must be a real one.
  const oldAllowed = from === null ? ZERO_OID.test(oldOid) : OID.test(from.toLowerCase()) && !ZERO_OID.test(from) && oldOid === from.toLowerCase();
  return (
    OID.test(oldOid) &&
    OID.test(newOid) &&
    oldOid.length === newOid.length &&
    oldAllowed &&
    !ZERO_OID.test(newOid) &&
    newOid === sha.toLowerCase() &&
    ref === `refs/heads/${branch}`
  );
}

// ---------- registries ----------

async function registryCall(request: Request, url: URL, ctx: OutboundCtx, fetchImpl: typeof fetch): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return refuse(url.hostname);
  const headers = withoutCredentials(request.headers);
  let current = url;
  for (let hop = 0; ; hop++) {
    const response = await fetchImpl(new Request(current, { method: request.method, headers, redirect: "manual" }));
    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) return response;
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return refuse(current.hostname);
    }
    if (hop >= MAX_REGISTRY_REDIRECTS || !isPlainHttps(next) || !ctx.registries.includes(next.hostname)) {
      await response.body?.cancel();
      return refuse(next.hostname);
    }
    await response.body?.cancel();
    current = next;
  }
}

// ---------- model calls ----------

async function modelCall(request: Request, url: URL, ctx: OutboundCtx, env: Env, fetchImpl: typeof fetch): Promise<Response> {
  if (request.method !== "POST" || !MODEL_PATHS.includes(url.pathname)) return refuse(url.hostname);

  const presented = bearer(request.headers.get("authorization")) ?? request.headers.get("x-api-key") ?? "";
  if (!ctx.roundToken || !(await sameToken(presented, ctx.roundToken))) {
    console.log({ event: "sandbox.model.denied", run: ctx.runId, reason: "no round token" });
    return text("no model access outside a round\n", 401);
  }

  let raw: string;
  try {
    raw = await new Response(request.body?.pipeThrough(byteCap(MAX_MODEL_BODY_BYTES)) ?? "").text();
  } catch {
    return text(`model request body is over ${MAX_MODEL_BODY_BYTES} bytes\n`, 413);
  }
  const bodyBytes = new TextEncoder().encode(raw).byteLength;
  let sent: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    sent = parsed as Record<string, unknown>;
  } catch {
    return text("model request body must be a JSON object\n", 400);
  }
  if (typeof sent.model !== "string" || sent.model === "") return text("model request needs a model\n", 400);
  // Only the run's build model: another could cost many times more than the budget allows for.
  if (sent.model !== ctx.buildModel) return text(`this run's model calls must use model ${ctx.buildModel}\n`, 400);
  const model = sent.model;
  // Only fields known to be safe go out: anything else (OpenRouter routing, plugins, n, ...) could bill
  // more, or another model or provider, than the one recorded.
  const body = allowedFields(sent, ctx.runId);
  // Text and tools only: a part pointing elsewhere (an image, a file) costs more than its bytes, so it
  // goes out as a short text note instead (refusing it would fail the round, and a resumed session
  // would send it again). A server tool (web search) bills on its own, so it is refused.
  const unsupported = textOnlyContent(body, ctx.runId) ?? unsupportedTools(body);
  if (unsupported !== null) return text(`model request refused: ${unsupported}\n`, 400);
  body.usage = { include: true };
  capOutputTokens(body);

  const reservation = await ctx.reserveModelCall(reservationUsd(await safePrice(ctx, model), bodyBytes));
  if (!reservation.ok) {
    switch (reservation.reason) {
      case "busy":
        return Response.json({ error: { message: `Too many model calls at once: at most ${MAX_MODEL_CALLS_IN_FLIGHT}. Wait for one to finish.` } }, { status: 429 });
      // The Ledger couldn't be reached: retryable, so a 429 (Pi retries), never a 402.
      case "unavailable":
        return Response.json({ error: { message: "Budget check unavailable. Try again shortly." } }, { status: 429 });
      case "factory_budget":
        return Response.json({ error: { message: "Factory budget reached" } }, { status: 402 });
      case "budget":
        return Response.json({ error: { message: "Budget reached" } }, { status: 402 });
    }
  }
  const release = () => ctx.releaseModelCall(reservation.id).catch((cause) => console.error({ event: "sandbox.model.release_failed", run: ctx.runId, error: errorName(cause) }));

  const headers = withoutCredentials(request.headers);
  // (withoutCredentials also drops cf-*: gateway controls such as cf-aig-custom-cost belong to the Worker alone.)
  headers.delete("content-length");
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
    console.error({ event: "sandbox.model.failed", run: ctx.runId, error: errorName(cause) });
    ctx.waitUntil(release());
    return text("model call failed\n", 502);
  }
  if (!response.ok) {
    ctx.waitUntil(release());
    return response;
  }
  if (!response.body) {
    ctx.waitUntil(record(ctx, model, null, reservation.id));
    return response;
  }

  // One branch goes to the client untouched; the other is scanned for usage after the fact.
  const [toClient, toScan] = response.body.tee();
  const isStream = (response.headers.get("content-type") ?? "").includes("text/event-stream");
  ctx.waitUntil((isStream ? usageFromStream(toScan) : usageFromJson(toScan)).then((tally) => record(ctx, model, tally, reservation.id)));
  return new Response(toClient, response);
}

/** Clamps max_tokens and max_completion_tokens to MAX_OUTPUT_TOKENS; sets max_tokens when neither is a usable number. */
function capOutputTokens(body: Record<string, unknown>): void {
  const usable = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 1;
  let capped = false;
  for (const field of ["max_tokens", "max_completion_tokens"]) {
    if (!(field in body)) continue;
    const value = body[field];
    if (usable(value)) {
      body[field] = Math.min(Math.floor(value), MAX_OUTPUT_TOKENS);
      capped = true;
    } else {
      delete body[field];
    }
  }
  if (!capped) body.max_tokens = MAX_OUTPUT_TOKENS;
}

/**
 * What one call is held at: its input (BYTES_PER_INPUT_TOKEN bytes of request body per token, all uncached) at the
 * model's input price, plus the max_tokens cap at its output price.
 */
function reservationUsd(price: Price, bodyBytes: number): number {
  return (bodyBytes / BYTES_PER_INPUT_TOKEN) * price.in + MAX_OUTPUT_TOKENS * price.out;
}

/** The model's price, or FALLBACK_PRICE when the lookup fails or gives an unusable rate: the budget never fails open. */
async function safePrice(ctx: OutboundCtx, model: string): Promise<Price> {
  try {
    const price = await ctx.priceOf(model);
    const usable = [price.in, price.out, price.cacheRead, price.cacheWrite].every((n) => Number.isFinite(n) && n >= 0);
    return usable ? price : FALLBACK_PRICE;
  } catch (cause) {
    console.warn({ event: "sandbox.model.price_failed", run: ctx.runId, error: errorName(cause) });
    return FALLBACK_PRICE;
  }
}

// Request fields passed on as they are: the OpenAI chat-completions and Anthropic messages fields a
// coding agent sends. Others are dropped (and logged by name).
const PASSED_FIELDS = new Set([
  "model",
  "messages",
  "system",
  "stream",
  "stream_options",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "top_k",
  "stop",
  "stop_sequences",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "response_format",
  "reasoning_effort",
  "seed",
]);

/** The request with only PASSED_FIELDS, plus reasoning and thinking with their token budgets capped. */
function allowedFields(sent: Record<string, unknown>, runId: string): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [field, value] of Object.entries(sent)) {
    if (PASSED_FIELDS.has(field)) body[field] = value;
    else if (field === "reasoning" && isPlainObject(value)) {
      // OpenRouter's reasoning: effort, a token budget, whether to leave it out of the reply.
      const r: Record<string, unknown> = {};
      for (const key of ["effort", "exclude", "enabled"]) if (key in value) r[key] = value[key];
      if ("max_tokens" in value) r.max_tokens = cappedTokens(value.max_tokens);
      body.reasoning = r;
    } else if (field === "thinking" && isPlainObject(value)) {
      // Anthropic's extended thinking: its type and token budget.
      const t: Record<string, unknown> = {};
      if ("type" in value) t.type = value.type;
      if ("budget_tokens" in value) t.budget_tokens = cappedTokens(value.budget_tokens);
      body.thinking = t;
    } else if (field !== "usage") dropped.push(field.slice(0, 40));
  }
  if (dropped.length > 0) console.log({ event: "sandbox.model.fields_dropped", run: runId, fields: dropped.slice(0, 20) });
  return body;
}

// Message content parts a coding agent's text-and-tools conversation uses: text, tool calls and
// results (both shapes), and Anthropic's thinking blocks (inline text, passed back between turns).
const CONTENT_PART_TYPES = new Set(["text", "tool_use", "tool_result", "tool_call", "thinking", "redacted_thinking"]);

/** What a message part other than CONTENT_PART_TYPES (an image, a file, audio) is replaced with. */
export const OMITTED_PART_TEXT = "[Phil left out an image or file here: this build's model calls carry text only.]";

/**
 * Replaces, in place, every part of the messages and system prompt that isn't one of CONTENT_PART_TYPES
 * (tool results' contents included) with a text part saying it was left out. Returns why the content
 * can't be read as text or a list of parts, or null.
 */
function textOnlyContent(body: Record<string, unknown>, runId: string): string | null {
  const replaced: string[] = [];
  const parts = (content: unknown): string | null => {
    if (content === undefined || content === null || typeof content === "string") return null;
    if (!Array.isArray(content)) return "message content must be text or a list of parts";
    for (let i = 0; i < content.length; i++) {
      const part: unknown = content[i];
      if (!isPlainObject(part) || typeof part.type !== "string" || !CONTENT_PART_TYPES.has(part.type)) {
        replaced.push(isPlainObject(part) && typeof part.type === "string" ? part.type.slice(0, 40) : "untyped");
        content[i] = { type: "text", text: OMITTED_PART_TEXT };
      } else if (part.type === "tool_result") {
        const inner = parts(part.content);
        if (inner !== null) return inner;
      }
    }
    return null;
  };
  const problem = ((): string | null => {
    const system = parts(body.system);
    if (system !== null) return system;
    if (body.messages === undefined) return null;
    if (!Array.isArray(body.messages)) return "messages must be a list";
    for (const message of body.messages) {
      if (!isPlainObject(message)) return "each message must be an object";
      const inner = parts(message.content);
      if (inner !== null) return inner;
    }
    return null;
  })();
  if (replaced.length > 0) console.log({ event: "sandbox.model.parts_replaced", run: runId, types: [...new Set(replaced)].slice(0, 10), count: replaced.length });
  return problem;
}

/**
 * Why tools or tool_choice name anything but the agent's own tools, or null. Allowed: OpenAI function
 * tools `{type: "function", function: {name}}` and Anthropic custom tools `{name, input_schema}` (no
 * type, or type "custom"). Server tools (web search, code execution, "openrouter:" tools) are refused.
 */
function unsupportedTools(body: Record<string, unknown>): string | null {
  const named = (value: unknown) => typeof value === "string" && value !== "";
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return "tools must be a list";
    for (const tool of body.tools) {
      const ok =
        isPlainObject(tool) &&
        ((tool.type === "function" && isPlainObject(tool.function) && named(tool.function.name)) ||
          ((tool.type === undefined || tool.type === "custom") && named(tool.name) && isPlainObject(tool.input_schema)));
      if (!ok) return `only function tools are allowed (got ${isPlainObject(tool) && typeof tool.type === "string" ? tool.type.slice(0, 40) : "an unknown tool"})`;
    }
  }
  const choice = body.tool_choice;
  if (choice !== undefined) {
    const ok =
      (typeof choice === "string" && ["auto", "none", "required", "any"].includes(choice)) ||
      (isPlainObject(choice) &&
        ((choice.type === "function" && isPlainObject(choice.function) && named(choice.function.name)) ||
          (typeof choice.type === "string" && ["auto", "any", "none"].includes(choice.type)) ||
          (choice.type === "tool" && named(choice.name))));
    if (!ok) return "tool_choice must be auto, none, required, any or one of the request's own tools";
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A token budget at most MAX_OUTPUT_TOKENS; the cap itself when it isn't a usable number. */
function cappedTokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.min(Math.floor(value), MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS;
}

// Charged for an ok model response that reported no usage at all, so the budget never fails open.
const FLAT_UNKNOWN_CALL_USD = 0.1;

const validCost = (cost: number): boolean => Number.isFinite(cost) && cost >= 0;

async function record(ctx: OutboundCtx, model: string, tally: Tally | null, reservation: string): Promise<void> {
  try {
    const noTokens = { model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const flat = (): AgentCallUsage => {
      console.warn({ event: "sandbox.model.usage_missing", run: ctx.runId, model });
      return { ...noTokens, costUsd: FLAT_UNKNOWN_CALL_USD };
    };
    let usage: AgentCallUsage;
    const reported = tally?.costUsd;
    if (!tally || !tally.tokensSeen) {
      usage = reported !== undefined && validCost(reported) ? { ...noTokens, costUsd: reported } : flat();
    } else {
      const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = tally;
      let costUsd = reported;
      if (costUsd === undefined || !validCost(costUsd)) {
        console.warn({ event: "sandbox.model.cost_missing", run: ctx.runId, model });
        const price = await safePrice(ctx, model);
        const uncachedInput = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
        costUsd = uncachedInput * price.in + cacheReadTokens * price.cacheRead + cacheWriteTokens * price.cacheWrite + outputTokens * price.out;
      }
      usage = validCost(costUsd) ? { model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd } : flat();
    }
    await ctx.recordAgentCall(usage, reservation);
  } catch (cause) {
    // The reservation stays until it expires: the budget errs on the side of refusing.
    console.error({ event: "sandbox.model.usage_failed", run: ctx.runId, error: errorName(cause) });
  }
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

/** Drops anything the container could use to authenticate or to steer Cloudflare (all cf-* headers). */
function withoutCredentials(source: Headers): Headers {
  const headers = new Headers(source);
  for (const name of [...headers.keys()]) if (name.startsWith("cf-")) headers.delete(name);
  for (const name of ["authorization", "proxy-authorization", "cookie", "x-api-key"]) headers.delete(name);
  return headers;
}

function refuse(host: string): Response {
  console.log({ event: "sandbox.outbound.denied", host });
  return text(`${host} is not allowed\n`, 403);
}

function text(body: string, status: number): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain" } });
}

function errorName(cause: unknown): string {
  return cause instanceof Error ? cause.name : "unknown";
}

// ---------- usage ----------

type Tally = {
  tokensSeen: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number | undefined;
};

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
    tally.tokensSeen = true;
    tally.inputTokens = num(u.prompt_tokens) ?? tally.inputTokens;
    tally.outputTokens = num(u.completion_tokens) ?? tally.outputTokens;
    tally.cacheReadTokens = num(details.cached_tokens) ?? tally.cacheReadTokens;
    tally.cacheWriteTokens = num(details.cache_write_tokens) ?? tally.cacheWriteTokens;
  } else if (num(u.input_tokens) !== undefined || num(u.output_tokens) !== undefined) {
    tally.tokensSeen = true;
    const cacheRead = num(u.cache_read_input_tokens);
    const cacheWrite = num(u.cache_creation_input_tokens);
    if (cacheRead !== undefined) tally.cacheReadTokens = cacheRead;
    if (cacheWrite !== undefined) tally.cacheWriteTokens = cacheWrite;
    const input = num(u.input_tokens);
    if (input !== undefined) tally.inputTokens = input + tally.cacheReadTokens + tally.cacheWriteTokens;
    tally.outputTokens = num(u.output_tokens) ?? tally.outputTokens;
  }
  const cost = num(u.cost);
  if (cost !== undefined) tally.costUsd = cost;
}

function applyEvent(tally: Tally, event: unknown): void {
  if (!event || typeof event !== "object") return;
  const e = event as Record<string, unknown>;
  // Anthropic message_start carries usage on the message; everything else carries it at the top.
  if (e.type === "message_start" && e.message && typeof e.message === "object") applyUsage(tally, (e.message as Record<string, unknown>).usage);
  applyUsage(tally, e.usage);
}

const emptyTally = (): Tally => ({ tokensSeen: false, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: undefined });

async function usageFromJson(stream: ReadableStream<Uint8Array>): Promise<Tally> {
  const tally = emptyTally();
  try {
    applyEvent(tally, JSON.parse(await new Response(stream).text()));
  } catch {
    // Unreadable or not JSON: no usage.
  }
  return tally;
}

/** Reads SSE line by line, keeping only the unfinished line in memory. A failed stream keeps what was read. */
async function usageFromStream(stream: ReadableStream<Uint8Array>): Promise<Tally> {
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
  try {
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
  } catch {
    // The stream failed part way; whatever usage arrived is kept.
  }
  return tally;
}
