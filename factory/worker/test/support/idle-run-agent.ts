import type { RunAgentStub } from "../../src/builds";

/**
 * Run agents that only note which runs were started, for tests about intake rather than builds: the
 * ProjectAgent starts a build when an item is found ready, and these keep the real RunAgent (and its
 * sandbox) out of it. The run stays queued, its item building.
 */
export function idleRunAgents() {
  const started: string[] = [];
  const stub = (_runId: string): RunAgentStub => ({
    async start(runId: string) {
      started.push(runId);
    },
    async answer() {},
    async nudge() {},
    async stop() {},
    async raiseBudget() {},
    async hold() {},
    async release() {},
  });
  return { started, stub };
}
