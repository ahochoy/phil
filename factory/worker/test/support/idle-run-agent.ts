import type { RunAgentStub } from "../../src/builds";

/**
 * Run agents that only note which runs were started, for tests about triage rather than builds: the
 * ProjectAgent starts a build when an item is found ready, and these keep the real RunAgent (and its
 * sandbox) out of it. The run stays queued, its item building.
 */
export function idleRunAgents() {
  const started: string[] = [];
  const stub = (_runId: string): RunAgentStub => ({
    async start(runId: string) {
      started.push(runId);
    },
    async answer() {
      return { ok: true } as const;
    },
    async nudge() {
      return { ok: true } as const;
    },
    async stop() {},
    async raiseBudget() {
      return { ok: true } as const;
    },
    async resumeFromFactoryBudget() {
      return { ok: true } as const;
    },
    async hold() {
      return { ok: true } as const;
    },
    async release() {},
  });
  return { started, stub };
}
