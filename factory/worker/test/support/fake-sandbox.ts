import { type ExecOptions, type ExecResult, SNAPSHOT_MAX_BYTES, type SandboxClient, type SnapshotResult } from "../../src/run/sandbox";

type Scripted = Partial<ExecResult> | ((command: string, opts: ExecOptions, sandbox: FakeSandbox) => Partial<ExecResult>);

/**
 * A sandbox in memory, for tests: files live in a map, `exec` answers from scripts keyed by command
 * prefix (the first matching script wins, in the order added), and `lose()` simulates the container's
 * disk going away. A command nobody scripted exits 127, so an unexpected command can't pass by accident.
 */
export class FakeSandbox implements SandboxClient {
  readonly files = new Map<string, string>();
  readonly execs: { command: string; cwd?: string; timeoutS?: number; login?: boolean }[] = [];
  startCount = 1;
  destroyed = false;
  snapshots = 0;
  restores = 0;
  discards = 0;
  /** Called at the start of each operation (to throw, or to interleave something mid-await). */
  readonly hooks: { start?: () => void; restore?: () => void; snapshot?: () => void; writeFile?: (path: string) => Promise<void> } = {};
  private readonly scripts: { prefix: string; result: Scripted }[] = [];
  private saved: Map<string, string> | null = null;

  script(prefix: string, result: Scripted): this {
    this.scripts.push({ prefix, result });
    return this;
  }

  /** Like script, but ahead of every script added so far (to override one for a single test). */
  scriptFirst(prefix: string, result: Scripted): this {
    this.scripts.unshift({ prefix, result });
    return this;
  }

  /** The container's disk is gone: files empty, and the next start reports a fresh disk. */
  lose(): void {
    this.files.clear();
    this.startCount++;
  }

  async start(): Promise<{ startCount: number }> {
    this.hooks.start?.();
    return { startCount: this.startCount };
  }

  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    this.execs.push({ command, cwd: opts.cwd, timeoutS: opts.timeoutS, login: opts.login });
    const match = this.scripts.find((s) => command.startsWith(s.prefix));
    if (!match) return { exitCode: 127, stdout: "", stderr: `FakeSandbox: no script for "${command}"`, timedOut: false };
    const partial = typeof match.result === "function" ? match.result(command, opts, this) : match.result;
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...partial };
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.hooks.writeFile?.(path);
    this.files.set(path, content);
  }

  async readFile(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  /** The size the next snapshots' archive comes to; over SNAPSHOT_MAX_BYTES, as CodeSandbox does, nothing is kept. */
  snapshotBytes = 1024;

  async snapshot(): Promise<SnapshotResult> {
    this.hooks.snapshot?.();
    if (this.snapshotBytes > SNAPSHOT_MAX_BYTES) {
      this.saved = null;
      return { saved: false, bytes: this.snapshotBytes };
    }
    this.snapshots++;
    this.saved = new Map(this.files);
    return { saved: true };
  }

  async discardSnapshot(): Promise<void> {
    this.discards++;
    this.saved = null;
  }

  async restore(): Promise<boolean> {
    this.hooks.restore?.();
    this.restores++;
    if (!this.saved) return false;
    this.files.clear();
    for (const [path, content] of this.saved) this.files.set(path, content);
    return true;
  }

  async destroy(): Promise<void> {
    this.files.clear();
    this.saved = null;
    this.destroyed = true;
  }
}
