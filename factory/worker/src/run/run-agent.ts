// The RunAgent: one Durable Object per build run (named by the run ID). It will drive the run (Task 6);
// for now it holds the run's ID and answers what the sandbox's outbound handler needs: the repo, the
// registries, the current round token and push branch, the budget left, and recording a model call Pi made.
import { DurableObject } from "cloudflare:workers";
import { getProject, getRun, recordModelCall, registryHosts, type Run } from "../db/repo";
import { type SqlDb, d1Sql } from "../db/sql";
import type { Env } from "../env";
import type { AgentCallUsage } from "./outbound";

export type RunHooks = { now?: () => number; db?: SqlDb };

/** What SandboxOutbound reads from the run agent to build an OutboundCtx. */
export type RunOutboundState = {
  repo: string;
  registries: string[];
  roundToken: string | null;
  pushBranch: string | null;
  budgetLeftUsd: number;
};

export class RunAgent extends DurableObject<Env> {
  // Test seams.
  hooks: RunHooks = {};

  private get db(): SqlDb {
    return this.hooks.db ?? d1Sql(this.env.DB);
  }

  async start(runId: string): Promise<void> {
    this.ctx.storage.kv.put("runId", runId);
  }

  async outboundContext(): Promise<RunOutboundState> {
    const run = await this.run();
    const project = await getProject(this.db, run.projectId);
    if (!project) throw new Error(`project ${run.projectId} of run ${run.id} not found`);
    return {
      repo: project.repo,
      registries: registryHosts(project),
      roundToken: this.ctx.storage.kv.get<string>("roundToken") ?? null,
      pushBranch: this.ctx.storage.kv.get<string>("pushBranch") ?? null,
      budgetLeftUsd: run.budgetUsd - run.spentUsd,
    };
  }

  /** The run's budget left right now (budget minus what its model calls have cost so far). */
  async budgetLeftUsd(): Promise<number> {
    const run = await this.run();
    return run.budgetUsd - run.spentUsd;
  }

  async recordAgentCall(u: AgentCallUsage): Promise<void> {
    const run = await this.run();
    await recordModelCall(this.db, { runId: run.id, itemId: run.itemId, step: "build", ...u });
  }

  override async alarm(): Promise<void> {}

  private async run(): Promise<Run> {
    const runId = this.ctx.storage.kv.get<string>("runId");
    if (!runId) throw new Error("run agent has no run");
    const run = await getRun(this.db, runId);
    if (!run) throw new Error(`run ${runId} not found`);
    return run;
  }
}
