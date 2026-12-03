import { Files, SandboxFileError } from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { REPO_DIR, ROOT_PATH, SWEEP_COMMAND } from "./commands";
import type { SandboxOutbound } from "./sandbox-outbound";

/**
 * The seam between a build run and its code container. The run agent talks only to this interface:
 * CodeSandbox implements it over a real Cloudflare container, and tests use an in-memory fake (containers
 * can't run in vitest).
 */
export interface SandboxClient {
  /** Ensures the container is up. startCount goes up each time it starts on a fresh disk, which tells the
   *  caller the repo (and Pi's sessions) were lost and need a restore. */
  start(): Promise<{ startCount: number }>;
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  writeFile(path: string, content: string): Promise<void>;
  /** null when the file doesn't exist. */
  readFile(path: string): Promise<string | null>;
  /**
   * Saves the agent's tree, Phil's bare repo and its index, and Pi's sessions (/home/agent/.pi) to the
   * sandbox's Durable Object storage, ownership and modes kept. It first kills every agent process (so
   * nothing changes a file under root while root reads the tree): call it only between rounds, never
   * while Pi, an install or the check is running. An archive over SNAPSHOT_MAX_BYTES isn't saved
   * (`saved: false`) and any earlier snapshot is forgotten, so a restore can't bring back an older round.
   */
  snapshot(): Promise<SnapshotResult>;
  /** Puts the last snapshot back (owners and modes as saved); false when there is none. */
  restore(): Promise<boolean>;
  /** Forgets the snapshot (after a failed one: the one left is from an older round). */
  discardSnapshot(): Promise<void>;
  /** Stops the container and forgets everything, snapshot included. */
  destroy(): Promise<void>;
}

/**
 * login: false runs the command with `bash -c` (no profile or rc file is read) and a fixed PATH and
 * HOME: for root's own commands, which must not run anything the sandbox's code could have planted.
 */
export type ExecOptions = { cwd?: string; timeoutS?: number; login?: boolean };
export type ExecResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };
export type SnapshotResult = { saved: true } | { saved: false; bytes: number };

// The largest snapshot archive kept: it is read whole into the Durable Object's memory (128 MB) to be
// stored, so a JavaScript repo with its node_modules could otherwise exhaust it.
export const SNAPSHOT_MAX_BYTES = 48 * 1024 * 1024;

/** The sandbox of one run: the CodeSandbox Durable Object named by the run's ID. */
export function sandboxFor(env: Env, runId: string): SandboxClient {
  const stub = env.CODE_SANDBOX.getByName(runId);
  return {
    start: () => stub.start(),
    exec: (command, opts) => stub.exec(command, opts),
    writeFile: (path, content) => stub.writeFile(path, content),
    readFile: (path) => stub.readFile(path),
    snapshot: () => stub.snapshot(),
    restore: () => stub.restore(),
    discardSnapshot: () => stub.discardSnapshot(),
    destroy: () => stub.destroy(),
  };
}

export { REPO_DIR };
const INACTIVITY_MS = 30 * 60 * 1_000;
const DEFAULT_TIMEOUT_S = 120;
const SNAPSHOT_TIMEOUT_S = 300;
// In root's /workspace, not /tmp, which the agent can write to.
const SNAPSHOT_PATH = "/workspace/.snapshot.tgz";
// The agent's tree and Phil's bare repo and index; Pi's sessions (/home/agent/.pi) when there are any.
const SNAPSHOT_PATHS = "workspace/repo workspace/base.git workspace/base.index";
// Durable Object storage caps one key plus value at a few MB; a repo tarball can be larger, so it is
// stored in 1 MiB chunks (`snapshot:0`, `snapshot:1`, ...) described by `snapshot-meta`.
const SNAPSHOT_CHUNK_BYTES = 1024 * 1024;
const CA_PATH = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
// Outbound HTTPS is intercepted by the Worker, so every tool in the container trusts its CA.
const TRUST_ENV = {
  GIT_SSL_CAINFO: CA_PATH,
  SSL_CERT_FILE: CA_PATH,
  CURL_CA_BUNDLE: CA_PATH,
  NODE_EXTRA_CA_CERTS: CA_PATH, // Pi runs on Node, which keeps its own CA list
  HOME: "/root",
};

type SnapshotMeta = { chunks: number; bytes: number; at: number };
type SandboxExports = { SandboxOutbound: LoopbackForExport<typeof SandboxOutbound> };
type StateWithExports = DurableObjectState & { readonly exports: Cloudflare.Exports & SandboxExports };

/**
 * One run's code container (named by the run ID). It holds the cloned repo and runs Pi and the tests.
 * It has no internet of its own: every HTTP(S) request it makes goes to SandboxOutbound, which applies
 * the run's rules (handleOutbound). No secret ever enters it.
 */
export class CodeSandbox extends DurableObject<Env> implements SandboxClient {
  readonly #container: Container;
  readonly #files: Files;
  readonly #exports: SandboxExports;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    if (ctx.container === undefined) throw new Error("Container attachment is unavailable");
    this.#container = ctx.container;
    this.#files = new Files(this.#container);
    this.#exports = (ctx as StateWithExports).exports;
  }

  async start(): Promise<{ startCount: number }> {
    await this.#ensure();
    return { startCount: this.ctx.storage.kv.get<number>("starts") ?? 0 };
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    await this.#ensure();
    const timeoutS = opts.timeoutS ?? DEFAULT_TIMEOUT_S;
    const login = opts.login !== false;
    const process = await this.#container.exec(["/bin/bash", login ? "-lc" : "-c", command], {
      cwd: opts.cwd ?? REPO_DIR,
      env: login ? TRUST_ENV : { ...TRUST_ENV, PATH: ROOT_PATH, HOME: "/root" },
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      process.kill();
    }, timeoutS * 1_000);
    try {
      const output = await process.output();
      const decoder = new TextDecoder();
      return { exitCode: output.exitCode, stdout: decoder.decode(output.stdout), stderr: decoder.decode(output.stderr), timedOut };
    } finally {
      clearTimeout(timer);
    }
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.#ensure();
    const parent = path.slice(0, path.lastIndexOf("/")) || "/";
    await this.#files.mkdir(parent, { recursive: true });
    await this.#files.writeFile(path, content);
  }

  async readFile(path: string): Promise<string | null> {
    await this.#ensure();
    try {
      return await (await this.#files.readFile(path)).text();
    } catch (cause) {
      if (SandboxFileError.is(cause) && cause.code === "ENOENT") return null;
      throw cause;
    }
  }

  async snapshot(): Promise<SnapshotResult> {
    // Root reads the agent's files: only once no agent process is left to swap one under it. The
    // archive's size comes from root's own stat of root's own file, before anything is read.
    const tar = await this.exec(
      `(${SWEEP_COMMAND}) && tar czf ${SNAPSHOT_PATH} -C / ${SNAPSHOT_PATHS} $(test -d /home/agent/.pi && echo home/agent/.pi) && stat -c %s ${SNAPSHOT_PATH}`,
      { cwd: "/", timeoutS: SNAPSHOT_TIMEOUT_S, login: false },
    );
    if (tar.exitCode !== 0) throw new Error(`snapshot failed (exit ${tar.exitCode}): ${tar.stderr.slice(0, 500)}`);
    const size = Number(tar.stdout.trim().split("\n").at(-1));
    if (!Number.isSafeInteger(size) || size > SNAPSHOT_MAX_BYTES) {
      await this.discardSnapshot();
      await this.exec(`rm -f ${SNAPSHOT_PATH}`, { cwd: "/", login: false });
      return { saved: false, bytes: Number.isSafeInteger(size) ? size : -1 };
    }
    // A view of the file's own buffer (no copy). The chunks below are copies on purpose: storing a view
    // would serialize the whole buffer under every key.
    const bytes = new Uint8Array(await (await this.#files.readFile(SNAPSHOT_PATH)).arrayBuffer());
    const kv = this.ctx.storage.kv;
    // One transaction: a crash mid-write leaves the previous snapshot whole.
    this.ctx.storage.transactionSync(() => {
      const previous = kv.get<SnapshotMeta>("snapshot-meta");
      for (let i = 0; i < (previous?.chunks ?? 0); i++) kv.delete(`snapshot:${i}`);
      const chunks = Math.ceil(bytes.length / SNAPSHOT_CHUNK_BYTES);
      for (let i = 0; i < chunks; i++) kv.put(`snapshot:${i}`, bytes.slice(i * SNAPSHOT_CHUNK_BYTES, (i + 1) * SNAPSHOT_CHUNK_BYTES));
      kv.put("snapshot-meta", { chunks, bytes: bytes.length, at: Date.now() } satisfies SnapshotMeta);
    });
    return { saved: true };
  }

  async restore(): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    const meta = kv.get<SnapshotMeta>("snapshot-meta");
    if (meta === undefined) return false;
    const bytes = new Uint8Array(meta.bytes);
    for (let i = 0; i < meta.chunks; i++) {
      const chunk = kv.get<Uint8Array>(`snapshot:${i}`);
      if (chunk === undefined) throw new Error(`snapshot chunk ${i} is missing`);
      bytes.set(chunk, i * SNAPSHOT_CHUNK_BYTES);
    }
    await this.#ensure();
    await this.#files.writeFile(SNAPSHOT_PATH, bytes);
    const untar = await this.exec(`rm -rf /workspace/repo /workspace/base.git /workspace/base.index /home/agent/.pi && tar xzf ${SNAPSHOT_PATH} -C /`, {
      cwd: "/",
      timeoutS: SNAPSHOT_TIMEOUT_S,
      login: false,
    });
    if (untar.exitCode !== 0) throw new Error(`restore failed (exit ${untar.exitCode}): ${untar.stderr.slice(0, 500)}`);
    return true;
  }

  async discardSnapshot(): Promise<void> {
    const kv = this.ctx.storage.kv;
    this.ctx.storage.transactionSync(() => {
      const meta = kv.get<SnapshotMeta>("snapshot-meta");
      for (let i = 0; i < (meta?.chunks ?? 0); i++) kv.delete(`snapshot:${i}`);
      kv.delete("snapshot-meta");
    });
  }

  async destroy(): Promise<void> {
    if (this.#container.running) await this.#container.destroy();
    await this.ctx.storage.deleteAll();
  }

  // Starts the container if it isn't running. A start is a fresh disk, so it bumps the start count.
  async #ensure(): Promise<void> {
    if (this.#container.running) return;
    this.#container.start({ image: this.#container.images.sandbox, instance: "standard-1", enableInternet: false });
    this.ctx.storage.kv.put("starts", (this.ctx.storage.kv.get<number>("starts") ?? 0) + 1);
    const outbound = this.#exports.SandboxOutbound({ props: { runId: this.ctx.id.name ?? "" } });
    await this.#container.interceptAllOutboundHttp(outbound);
    await this.#container.interceptOutboundHttps("*", outbound);
    await this.#container.setInactivityTimeout(INACTIVITY_MS);
  }
}
