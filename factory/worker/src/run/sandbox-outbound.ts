import { WorkerEntrypoint } from "cloudflare:workers";
import { d1Sql } from "../db/sql";
import type { Env } from "../env";
import { type Price, priceFor } from "../model/prices";
import { type AgentCallUsage, type ModelCallReservation, type OutboundCtx, handleOutbound } from "./outbound";
import type { RunOutboundState } from "./run-agent";

/** The run agent as SandboxOutbound uses it (a Durable Object stub in production, a plain object in tests). */
export type RunAgentPort = {
  outboundContext(): Promise<RunOutboundState>;
  reserveModelCall(estimateUsd: number): Promise<ModelCallReservation>;
  releaseModelCall(reservation: string): Promise<void>;
  recordAgentCall(u: AgentCallUsage, reservation: string): Promise<void>;
};

const UNAVAILABLE = "outbound unavailable\n";

/**
 * The code sandbox's outbound handler: CodeSandbox routes every HTTP(S) request its container makes here,
 * with the run's ID as props. The rules are handleOutbound's; this builds their context from the run agent.
 */
export class SandboxOutbound extends WorkerEntrypoint<Env, { runId: string }> {
  override async fetch(request: Request): Promise<Response> {
    const runId = this.ctx.props.runId;
    const agent = this.env.RUN_AGENT.getByName(runId);
    const waitUntil = (p: Promise<unknown>) => this.ctx.waitUntil(p);
    const db = d1Sql(this.env.DB);
    const priceOf = async (model: string) => (await priceFor(model, { db, waitUntil })).price;
    return serveSandboxRequest(request, this.env, () => outboundContextFor(runId, agent, waitUntil, priceOf));
  }
}

/** The OutboundCtx for one request. Budget and in-flight checks go to the run agent at the moment of each call. */
export async function outboundContextFor(
  runId: string,
  agent: RunAgentPort,
  waitUntil: (p: Promise<unknown>) => void,
  priceOf: (model: string) => Promise<Price>,
): Promise<OutboundCtx> {
  const state = await agent.outboundContext();
  return {
    runId,
    repo: state.repo,
    registries: state.registries,
    roundToken: state.roundToken,
    pushBranch: state.pushBranch,
    pushSha: state.pushSha,
    pushFrom: state.pushFrom,
    buildModel: state.buildModel,
    priceOf,
    reserveModelCall: (usd) => agent.reserveModelCall(usd),
    releaseModelCall: (id) => agent.releaseModelCall(id),
    recordAgentCall: (u, reservation) => agent.recordAgentCall(u, reservation),
    waitUntil,
  };
}

/**
 * Builds the context and applies handleOutbound. Any failure is a plain 502 with a fixed body: no error
 * text (which could carry a token or other detail) ever goes back to the container.
 */
export async function serveSandboxRequest(
  request: Request,
  env: Env,
  buildContext: () => Promise<OutboundCtx>,
  handle: typeof handleOutbound = handleOutbound,
): Promise<Response> {
  try {
    return await handle(request, await buildContext(), env);
  } catch (err) {
    // For Phil's developers: the error's class only, never its message (it may hold a token).
    console.error("sandbox outbound failed", { error: err instanceof Error ? err.name : "unknown" });
    return new Response(UNAVAILABLE, { status: 502 });
  }
}
