// Spike: Phil in a Cloudflare Container, its repo in a Cloudflare Sandbox, secrets only here.
//
//   Worker ── PhilRunner (Durable Object + Phil container, internet off)
//                │  every HTTP request the container makes goes to PhilOutbound:
//                │    http://sandbox.internal/*  -> CodeSandbox RPC (exec, upload, download, clone)
//                │    https://openrouter.ai/*    -> forwarded with the real key from Secrets Store
//                │    anything else              -> 403
//             CodeSandbox (Durable Object + sandbox container, internet off)
//                   outbound: GitHub only (to clone); no secrets ever enter it.

import { Files, SandboxFileError } from "@cloudflare/sandbox";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

const REPO = "/workspace/repo";
const INACTIVITY_MS = 30 * 60 * 1_000;
const ROUND_TOKEN_TTL_MS = 20 * 60 * 1_000; // longer than a Pi round's 15-minute timeout
const WATCH_MS = 15 * 1_000; // how often PhilRunner checks that Phil's container is still up
const ITEM_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SANDBOX_HOSTS = ["github.com", "codeload.github.com"];
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const TRUST_ENV = {
  GIT_SSL_CAINFO: CA_PATH,
  SSL_CERT_FILE: CA_PATH,
  CURL_CA_BUNDLE: CA_PATH,
  NODE_EXTRA_CA_CERTS: CA_PATH, // Pi runs on Node, which keeps its own CA list
  HOME: "/root",
};

interface Env {
  PHIL: DurableObjectNamespace<PhilRunner>;
  CODE_SANDBOX: DurableObjectNamespace<CodeSandbox>;
  OPENROUTER_KEY: SecretsStoreSecret;
  AI_GATEWAY_TOKEN: SecretsStoreSecret;
  ACCOUNT_ID: string;
  AI_GATEWAY_ID: string; // empty: call OpenRouter directly
  SPIKE_TOKEN: string;
}

interface RunRequest {
  repo_url: string;
  task: string;
  acceptance: string[];
  test_cmd: string;
  model: string;
  runner?: "run" | "handoff" | "durable"; // durable: the handoff as a checkpointed graph (spike 2)
  pi_model?: string;
}

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
}

type ExportsOf<T> = DurableObjectState & { readonly exports: Cloudflare.Exports & T };

// ---- Phil's outbound handler: the bridge to the sandbox, and the only door to the model API.
export class PhilOutbound extends WorkerEntrypoint<Env, { item: string }> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === "sandbox.internal") return this.#bridge(url.pathname, request);
    if (url.hostname === "state.internal") return this.#state(url.pathname, request);
    if (isOpenRouter(url)) return forwardToOpenRouter(this.env, request, "phil", this.ctx.props.item);
    console.log({ event: "phil.outbound.denied", host: url.hostname });
    return new Response(`${url.hostname} is not allowed\n`, { status: 403 });
  }

  async #bridge(path: string, request: Request): Promise<Response> {
    const sandbox = this.env.CODE_SANDBOX.getByName(this.ctx.props.item);
    const body = (await request.json()) as Record<string, any>;
    if (path === "/exec") return Response.json(await sandbox.exec(body.command, body.cwd, body.timeout_s));
    if (path === "/upload") return Response.json({ results: await sandbox.upload(body.files) });
    if (path === "/download") return Response.json({ results: await sandbox.download(body.paths) });
    if (path === "/clone") return Response.json(await sandbox.clone(body.url));
    if (path === "/status") return Response.json(await sandbox.status());
    if (path === "/snapshot") return Response.json(await sandbox.snapshot(body.label));
    if (path === "/restore") return Response.json(await sandbox.restore());
    if (path === "/grant") return Response.json({ token: await sandbox.grant() });
    if (path === "/revoke") return Response.json(await sandbox.revoke());
    return new Response("unknown bridge call\n", { status: 404 });
  }

  // Phil's run state lives in its Durable Object, not on the container's disk.
  async #state(path: string, request: Request): Promise<Response> {
    const phil = this.env.PHIL.getByName(this.ctx.props.item);
    const body = (await request.json()) as Record<string, any>;
    if (path === "/load") return Response.json({ b64: await phil.loadState() });
    if (path === "/save") return Response.json(await phil.saveState(body.b64));
    if (path === "/done") return Response.json(await phil.markDone(body.ok));
    return new Response("unknown state call\n", { status: 404 });
  }
}

// ---- The sandbox's outbound handler: GitHub for the clone, and the model API for a worker agent
// (Pi) running in the sandbox. The key is added here, so the sandbox never sees it. Model calls are
// narrowed: POST to the chat endpoints only, and only with the token Phil granted for the current
// round (Pi holds it as its "API key"), so code in the sandbox can't spend outside a round.
const SANDBOX_MODEL_PATHS = ["/api/v1/messages", "/api/v1/chat/completions"];

export class SandboxOutbound extends WorkerEntrypoint<Env, { item: string }> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const host = url.hostname;
    if (SANDBOX_HOSTS.includes(host)) return fetch(request);
    if (isOpenRouter(url)) {
      if (request.method !== "POST" || !SANDBOX_MODEL_PATHS.includes(url.pathname)) {
        console.log({ event: "sandbox.model.denied", reason: "endpoint", method: request.method, path: url.pathname });
        return new Response("model endpoint not allowed\n", { status: 403 });
      }
      const presented = bearer(request.headers.get("authorization")) ?? request.headers.get("x-api-key") ?? "";
      const granted = await this.env.CODE_SANDBOX.getByName(this.ctx.props.item).currentToken();
      if (!granted || presented !== granted) {
        console.log({ event: "sandbox.model.denied", reason: "no round token" });
        return new Response("no model access outside a round\n", { status: 403 });
      }
      return forwardToOpenRouter(this.env, request, "sandbox", this.ctx.props.item);
    }
    console.log({ event: "sandbox.outbound.denied", host });
    return new Response(`${host} is not allowed\n`, { status: 403 });
  }
}

// ---- The code sandbox for one item.
export class CodeSandbox extends DurableObject<Env> {
  readonly #container: Container;
  readonly #files: Files;
  readonly #exports: ExportsOf<{ SandboxOutbound: LoopbackForExport<typeof SandboxOutbound> }>["exports"];

  constructor(ctx: ExportsOf<{ SandboxOutbound: LoopbackForExport<typeof SandboxOutbound> }>, env: Env) {
    super(ctx, env);
    this.#container = requireContainer(ctx);
    this.#files = new Files(this.#container);
    this.#exports = ctx.exports;
  }

  async exec(command: string, cwd = REPO, timeoutS = 120): Promise<CommandResult> {
    await this.#ensure();
    const started = Date.now();
    // Outbound HTTPS is intercepted by the Worker, so tools trust its CA.
    const process = await this.#container.exec(["/bin/bash", "-lc", command], { cwd, env: TRUST_ENV });
    const timer = setTimeout(() => process.kill(), timeoutS * 1_000);
    try {
      const output = await process.output();
      const decoder = new TextDecoder();
      return {
        exitCode: output.exitCode,
        stdout: decoder.decode(output.stdout),
        stderr: decoder.decode(output.stderr),
        timedOut: Date.now() - started >= timeoutS * 1_000,
        ms: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async clone(url: string): Promise<CommandResult> {
    return this.exec(`rm -rf ${REPO} && git clone --depth 1 ${shellQuote(url)} ${REPO}`, "/workspace", 300);
  }

  async upload(files: { path: string; b64: string }[]): Promise<{ error?: string }[]> {
    await this.#ensure();
    const results: { error?: string }[] = [];
    for (const file of files) {
      try {
        const parent = file.path.slice(0, file.path.lastIndexOf("/")) || "/";
        await this.exec(`mkdir -p ${shellQuote(parent)}`, "/", 30);
        const bytes = Uint8Array.from(atob(file.b64), (c) => c.charCodeAt(0));
        await this.#files.writeFile(file.path, new Blob([bytes]).stream());
        results.push({});
      } catch (cause) {
        results.push({ error: fileError(cause) });
      }
    }
    return results;
  }

  async download(paths: string[]): Promise<{ b64?: string; error?: string }[]> {
    await this.#ensure();
    const results: { b64?: string; error?: string }[] = [];
    for (const path of paths) {
      try {
        const bytes = new Uint8Array(await (await this.#files.readFile(path)).arrayBuffer());
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        results.push({ b64: btoa(binary) });
      } catch (cause) {
        results.push({ error: fileError(cause) });
      }
    }
    return results;
  }

  // How many times this item's sandbox container has started: a change tells Phil its disk was lost.
  async status(): Promise<{ starts: number; running: boolean; snapshot?: unknown }> {
    await this.#ensure(); // a dead sandbox restarts here, so its start count shows the loss at once
    return {
      starts: this.ctx.storage.kv.get<number>("starts") ?? 0,
      running: this.#container.running,
      snapshot: this.ctx.storage.kv.get("snapshot-meta"),
    };
  }

  // The repo and Pi's sessions, tarred into this Durable Object's storage (R2 in the product).
  async snapshot(label: string): Promise<Record<string, unknown>> {
    const began = Date.now();
    const tar = await this.exec("tar czf /tmp/snapshot.tgz -C / workspace/repo $(test -d /root/.pi && echo root/.pi)", "/", 120);
    if (tar.exitCode !== 0) throw new Error(`snapshot failed: ${tar.stderr}`);
    const bytes = new Uint8Array(await (await this.#files.readFile("/tmp/snapshot.tgz")).arrayBuffer());
    this.ctx.storage.kv.put("snapshot", bytes);
    const meta = { label, bytes: bytes.length, ms: Date.now() - began, at: Date.now() };
    this.ctx.storage.kv.put("snapshot-meta", meta);
    return meta;
  }

  async restore(): Promise<Record<string, unknown>> {
    const began = Date.now();
    const bytes = this.ctx.storage.kv.get<Uint8Array>("snapshot");
    if (bytes === undefined) return { restored: false };
    await this.#ensure();
    await this.#files.writeFile("/tmp/snapshot.tgz", new Blob([bytes]).stream());
    const untar = await this.exec("rm -rf /workspace/repo /root/.pi && tar xzf /tmp/snapshot.tgz -C /", "/", 120);
    if (untar.exitCode !== 0) throw new Error(`restore failed: ${untar.stderr}`);
    return { restored: true, ...(this.ctx.storage.kv.get("snapshot-meta") as object), ms: Date.now() - began };
  }

  // A round token also expires on its own, so a crashed or stuck run can't leave model access open.
  async grant(): Promise<string> {
    const token = `round-${crypto.randomUUID()}`;
    this.ctx.storage.kv.put("round-token", { token, expires: Date.now() + ROUND_TOKEN_TTL_MS });
    return token;
  }

  async revoke(): Promise<{ revoked: true }> {
    this.ctx.storage.kv.delete("round-token");
    return { revoked: true };
  }

  async currentToken(): Promise<string | undefined> {
    const grant = this.ctx.storage.kv.get<{ token: string; expires: number }>("round-token");
    if (grant === undefined || Date.now() > grant.expires) return undefined;
    return grant.token;
  }

  async kill(): Promise<void> {
    if (this.#container.running) await this.#container.destroy();
  }

  async destroy(): Promise<void> {
    if (this.#container.running) await this.#container.destroy();
    await this.ctx.storage.deleteAll();
  }

  async #ensure(): Promise<void> {
    if (this.#container.running) return;
    this.#container.start({ image: this.#container.images.sandbox, instance: "standard-1", enableInternet: false });
    this.ctx.storage.kv.put("starts", (this.ctx.storage.kv.get<number>("starts") ?? 0) + 1);
    const outbound = this.#exports.SandboxOutbound({ props: { item: this.ctx.id.name ?? "" } });
    await this.#container.interceptAllOutboundHttp(outbound);
    await this.#container.interceptOutboundHttps("*", outbound);
    await this.#container.setInactivityTimeout(INACTIVITY_MS);
  }
}

// ---- Phil's container for one item.
export class PhilRunner extends DurableObject<Env> {
  readonly #container: Container;
  readonly #files: Files;
  readonly #exports: ExportsOf<{ PhilOutbound: LoopbackForExport<typeof PhilOutbound> }>["exports"];

  constructor(ctx: ExportsOf<{ PhilOutbound: LoopbackForExport<typeof PhilOutbound> }>, env: Env) {
    super(ctx, env);
    this.#container = requireContainer(ctx);
    this.#files = new Files(this.#container);
    this.#exports = ctx.exports;
  }

  async start(item: string, run: RunRequest): Promise<{ container_start_ms: number }> {
    const started = Date.now();
    // Kept so the alarm can relaunch Phil if its container dies before the run is done.
    this.ctx.storage.kv.put("item", item);
    this.ctx.storage.kv.put("run", run);
    this.ctx.storage.kv.put("done", false);
    this.ctx.storage.kv.put("restarts", []);
    await this.ctx.storage.setAlarm(Date.now() + WATCH_MS);
    const containerStartMs = await this.#launch(item, run);
    this.ctx.storage.kv.put("started", { at: started, containerStartMs });
    return { container_start_ms: containerStartMs };
  }

  // The watchdog: Phil's container died (host restart, crash, kill) and the run isn't done.
  override async alarm(): Promise<void> {
    const item = this.ctx.storage.kv.get<string>("item");
    const run = this.ctx.storage.kv.get<RunRequest>("run");
    if (!item || !run || this.ctx.storage.kv.get("done")) return;
    if (!this.#container.running) {
      const ms = await this.#launch(item, run);
      const restarts = this.ctx.storage.kv.get<object[]>("restarts") ?? [];
      restarts.push({ at: Date.now(), container_start_ms: ms });
      this.ctx.storage.kv.put("restarts", restarts);
      console.log({ event: "phil.restarted", item, count: restarts.length });
    }
    await this.ctx.storage.setAlarm(Date.now() + WATCH_MS);
  }

  async loadState(): Promise<string | null> {
    return this.ctx.storage.kv.get<string>("checkpoint") ?? null;
  }

  async saveState(b64: string): Promise<{ bytes: number }> {
    this.ctx.storage.kv.put("checkpoint", b64);
    return { bytes: b64.length };
  }

  async markDone(ok: boolean): Promise<{ done: true }> {
    this.ctx.storage.kv.put("done", true);
    this.ctx.storage.kv.put("ok", ok);
    await this.ctx.storage.deleteAlarm();
    return { done: true };
  }

  async kill(): Promise<void> {
    if (this.#container.running) await this.#container.destroy();
  }

  async #launch(item: string, run: RunRequest): Promise<number> {
    const started = Date.now();
    if (!this.#container.running) {
      this.#container.start({ image: this.#container.images.phil, instance: "standard-1", enableInternet: false });
      const outbound = this.#exports.PhilOutbound({ props: { item } });
      await this.#container.interceptAllOutboundHttp(outbound);
      await this.#container.interceptOutboundHttps("openrouter.ai", outbound);
      await this.#container.setInactivityTimeout(INACTIVITY_MS);
    }
    // Resolves when the process starts; the run goes on in the background and writes /tmp/phil.
    await this.#container.exec(["/bin/sh", "/app/start-run.sh"], {
      cwd: "/app",
      env: {
        ITEM: item,
        REPO_URL: run.repo_url,
        TASK: run.task,
        ACCEPTANCE: JSON.stringify(run.acceptance),
        TEST_CMD: run.test_cmd,
        MODEL: run.model,
        RUNNER: run.runner ?? "run",
        PI_MODEL: run.pi_model ?? "anthropic/claude-haiku-4.5",
        OPENROUTER_API_KEY: "added-by-the-worker", // never the real key
        HOME: "/root",
      },
    });
    return Date.now() - started;
  }

  async status(): Promise<Record<string, unknown>> {
    const watch = {
      started: this.ctx.storage.kv.get("started"),
      restarts: this.ctx.storage.kv.get("restarts"),
      done: this.ctx.storage.kv.get("done"),
      checkpoint_bytes: this.ctx.storage.kv.get<string>("checkpoint")?.length,
    };
    if (!this.#container.running) return { state: "not running", ...watch };
    const exit = await this.#read("/tmp/phil/exit");
    const log = (await this.#read("/tmp/phil/out.log")) ?? "";
    return {
      state: exit === undefined ? "running" : "done",
      exit: exit?.trim(),
      ...watch,
      result: exit === undefined ? undefined : JSON.parse((await this.#read("/tmp/phil/result.json")) ?? "null"),
      log_tail: log.slice(-3_000),
    };
  }

  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    if (this.#container.running) await this.#container.destroy();
    await this.ctx.storage.deleteAll();
  }

  async #read(path: string): Promise<string | undefined> {
    try {
      return await (await this.#files.readFile(path)).text();
    } catch (cause) {
      if (SandboxFileError.is(cause) && cause.code === "ENOENT") return undefined;
      throw cause;
    }
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    if (!env.SPIKE_TOKEN || request.headers.get("authorization") !== `Bearer ${env.SPIKE_TOKEN}`) {
      return new Response("unauthorized\n", { status: 401 });
    }
    const match = /^\/items\/([^/]+)(\/run|\/status|\/kill\/phil|\/kill\/sandbox|\/gateway-logs)?$/.exec(new URL(request.url).pathname);
    if (match === null || !ITEM_PATTERN.test(match[1])) return new Response("not found\n", { status: 404 });
    const [, item, action] = match;
    const phil = env.PHIL.getByName(item);
    if (action === "/gateway-logs" && request.method === "GET") return gatewayLogs(env, item);
    // Chaos for spike 2: kill one container without touching any Durable Object's storage.
    if (action === "/kill/phil" && request.method === "POST") {
      await phil.kill();
      return new Response(null, { status: 204 });
    }
    if (action === "/kill/sandbox" && request.method === "POST") {
      await env.CODE_SANDBOX.getByName(item).kill();
      return new Response(null, { status: 204 });
    }
    if (action === "/run" && request.method === "POST") {
      return Response.json(await phil.start(item, (await request.json()) as RunRequest));
    }
    if (action === "/status" && request.method === "GET") return Response.json(await phil.status());
    if (action === undefined && request.method === "DELETE") {
      await phil.destroy();
      await env.CODE_SANDBOX.getByName(item).destroy();
      return new Response(null, { status: 204 });
    }
    return new Response("method not allowed\n", { status: 405 });
  },
} satisfies ExportedHandler<Env>;

function isOpenRouter(url: URL): boolean {
  return url.hostname === "openrouter.ai" && url.protocol === "https:" && url.pathname.startsWith("/api/v1/");
}

// Adds the real key from Secrets Store, and (spike 3) sends the call through AI Gateway, tagged with
// the item and who made it, so the gateway's logs give cost per ticket. Logs never include a key.
async function forwardToOpenRouter(env: Env, request: Request, from: "phil" | "sandbox", item: string): Promise<Response> {
  const key = await env.OPENROUTER_KEY.get();
  const headers = new Headers(request.headers);
  headers.delete("x-api-key");
  // Gateway controls belong to the Worker alone: a container must not set its own cost, metadata,
  // caching or logging (cf-aig-custom-cost, cf-aig-collect-log-payload...).
  for (const name of [...headers.keys()]) if (name.toLowerCase().startsWith("cf-")) headers.delete(name);
  headers.set("Authorization", `Bearer ${key}`);
  const original = new URL(request.url);
  let target = original.toString();
  if (env.AI_GATEWAY_ID) {
    // https://openrouter.ai/api/v1/... -> https://gateway.ai.cloudflare.com/v1/{account}/{gateway}/openrouter/v1/...
    target = `${gatewayBase(env)}/openrouter${original.pathname.replace(/^\/api/, "")}${original.search}`;
    headers.set("cf-aig-authorization", `Bearer ${await env.AI_GATEWAY_TOKEN.get()}`);
    headers.set("cf-aig-metadata", JSON.stringify({ item, from }));
  }
  const began = Date.now();
  const response = await fetch(new Request(target, { method: request.method, headers, body: request.body }));
  console.log({
    event: "model.call", from, item, path: original.pathname, via: env.AI_GATEWAY_ID ? "gateway" : "direct",
    status: response.status, ms_to_headers: Date.now() - began, gateway_log: response.headers.get("cf-aig-log-id"),
  });
  return response;
}

function gatewayBase(env: Env): string {
  return `https://gateway.ai.cloudflare.com/v1/${env.ACCOUNT_ID}/${env.AI_GATEWAY_ID}`;
}

// The gateway's own record of an item's model calls: tokens, cost, cache and latency per call.
async function gatewayLogs(env: Env, item: string): Promise<Response> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/ai-gateway/gateways/${env.AI_GATEWAY_ID}/logs?per_page=50&order_by=created_at&order_by_direction=desc`;
  const answer = await fetch(url, { headers: { Authorization: `Bearer ${await env.AI_GATEWAY_TOKEN.get()}` } });
  if (!answer.ok) return new Response(`gateway logs: ${answer.status} ${await answer.text()}\n`, { status: 502 });
  const body = (await answer.json()) as { result: Record<string, any>[] };
  const rows = body.result.filter((row) => JSON.stringify(row.metadata ?? "").includes(`"item":"${item}"`) || JSON.stringify(row.metadata ?? "").includes(`\\"item\\":\\"${item}\\"`));
  return Response.json({
    count: rows.length,
    rows: rows.map((row) => ({
      at: row.created_at, model: row.model, provider: row.provider, path: row.path, status: row.status_code,
      tokens_in: row.tokens_in, tokens_out: row.tokens_out, cost: row.cost, cached: row.cached,
      duration_ms: row.duration, metadata: row.metadata,
    })),
    sample_keys: body.result[0] ? Object.keys(body.result[0]) : [],
  });
}

function bearer(header: string | null): string | undefined {
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
}

function requireContainer(ctx: DurableObjectState): Container {
  if (ctx.container === undefined) throw new Error("Container attachment is unavailable");
  return ctx.container;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function fileError(cause: unknown): string {
  if (SandboxFileError.is(cause)) return cause.code === "ENOENT" ? "file_not_found" : cause.code;
  return String(cause);
}
