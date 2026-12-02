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
  SPIKE_TOKEN: string;
}

interface RunRequest {
  repo_url: string;
  task: string;
  acceptance: string[];
  test_cmd: string;
  model: string;
  runner?: "run" | "handoff"; // handoff: Pi implements in the sandbox, Phil reviews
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
    if (isOpenRouter(url)) return forwardToOpenRouter(this.env, request, "phil");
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
    return new Response("unknown bridge call\n", { status: 404 });
  }
}

// ---- The sandbox's outbound handler: GitHub for the clone, and the model API for a worker agent
// (Pi) running in the sandbox. The key is added here, so the sandbox never sees it.
export class SandboxOutbound extends WorkerEntrypoint<Env> {
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const host = url.hostname;
    if (SANDBOX_HOSTS.includes(host)) return fetch(request);
    if (isOpenRouter(url)) return forwardToOpenRouter(this.env, request, "sandbox");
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

  async destroy(): Promise<void> {
    if (this.#container.running) await this.#container.destroy();
  }

  async #ensure(): Promise<void> {
    if (this.#container.running) return;
    this.#container.start({ image: this.#container.images.sandbox, instance: "standard-1", enableInternet: false });
    const outbound = this.#exports.SandboxOutbound({ props: {} });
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
    const containerStartMs = Date.now() - started;
    this.ctx.storage.kv.put("started", { at: started, containerStartMs });
    return { container_start_ms: containerStartMs };
  }

  async status(): Promise<Record<string, unknown>> {
    if (!this.#container.running) return { state: "not running", started: this.ctx.storage.kv.get("started") };
    const exit = await this.#read("/tmp/phil/exit");
    const log = (await this.#read("/tmp/phil/out.log")) ?? "";
    return {
      state: exit === undefined ? "running" : "done",
      exit: exit?.trim(),
      started: this.ctx.storage.kv.get("started"),
      result: exit === undefined ? undefined : JSON.parse((await this.#read("/tmp/phil/result.json")) ?? "null"),
      log_tail: log.slice(-3_000),
    };
  }

  async destroy(): Promise<void> {
    if (this.#container.running) await this.#container.destroy();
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
    const match = /^\/items\/([^/]+)(\/run|\/status)?$/.exec(new URL(request.url).pathname);
    if (match === null || !ITEM_PATTERN.test(match[1])) return new Response("not found\n", { status: 404 });
    const [, item, action] = match;
    const phil = env.PHIL.getByName(item);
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

// Adds the real key from Secrets Store. Logs only whether a key was found and the call's outcome.
async function forwardToOpenRouter(env: Env, request: Request, from: "phil" | "sandbox"): Promise<Response> {
  const key = await env.OPENROUTER_KEY.get();
  const headers = new Headers(request.headers);
  headers.set("Authorization", `Bearer ${key}`);
  const response = await fetch(new Request(request, { headers }));
  console.log({ event: "model.call", from, path: new URL(request.url).pathname, keyLength: key.length, status: response.status });
  return response;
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
