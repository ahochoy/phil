import { describe, expect, test } from "vitest";
import { FakeSandbox } from "../support/fake-sandbox";

describe("FakeSandbox", () => {
  test("FakeSandbox scripted exec and lose", async () => {
    const sandbox = new FakeSandbox();
    sandbox.script("git status", { stdout: "clean\n" });
    sandbox.script("npm test", (command) => ({ exitCode: 1, stderr: `failed: ${command}` }));

    expect(await sandbox.start()).toEqual({ startCount: 1 });
    expect(await sandbox.exec("git status --short", { cwd: "/workspace/repo" })).toEqual({
      exitCode: 0,
      stdout: "clean\n",
      stderr: "",
      timedOut: false,
    });
    expect(await sandbox.exec("npm test -- --run")).toMatchObject({ exitCode: 1, stderr: "failed: npm test -- --run" });
    // A command nobody scripted fails loudly rather than passing by accident.
    expect((await sandbox.exec("rm -rf /")).exitCode).toBe(127);
    expect(sandbox.execs.map((e) => e.command)).toEqual(["git status --short", "npm test -- --run", "rm -rf /"]);
    expect(sandbox.execs[0].cwd).toBe("/workspace/repo");

    await sandbox.writeFile("/workspace/repo/a.txt", "hello");
    expect(await sandbox.readFile("/workspace/repo/a.txt")).toBe("hello");
    expect(await sandbox.readFile("/workspace/repo/missing.txt")).toBeNull();

    sandbox.lose();
    expect(await sandbox.readFile("/workspace/repo/a.txt")).toBeNull();
    expect((await sandbox.start()).startCount).toBe(2);
  });

  test("snapshot and restore bring the files back after a loss", async () => {
    const sandbox = new FakeSandbox();
    expect(await sandbox.restore()).toBe(false);

    await sandbox.writeFile("/workspace/repo/a.txt", "v1");
    await sandbox.snapshot();
    await sandbox.writeFile("/workspace/repo/a.txt", "v2");
    sandbox.lose();

    expect(await sandbox.restore()).toBe(true);
    expect(await sandbox.readFile("/workspace/repo/a.txt")).toBe("v1");

    await sandbox.destroy();
    expect(await sandbox.readFile("/workspace/repo/a.txt")).toBeNull();
    expect(await sandbox.restore()).toBe(false);
  });
});
