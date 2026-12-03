// A lost sandbox. The container can restart on a fresh disk at any time (a crash, a deploy, a paused
// run's sandbox sleeping past its inactivity timeout): the agent's tree, Phil's bare repo and Pi's
// session are gone. SandboxClient.start() reports it as a higher start count than the run last saw.
//
// Before each step that needs the sandbox's state, the run agent checks. When the disk is new:
//   - with a snapshot (taken after each round, steps.ts wait): it is restored. A round that was in
//     flight runs again with --continue (Pi's session after the round before it is back), with the
//     prompt it had and a fresh round token; a review or PR not yet pushed is reviewed again (the
//     reviewed tree was recorded after the snapshot); otherwise the step carries on.
//     Feed: "Sandbox restarted; resuming round N".
//   - without one (nothing finished a round yet, or the snapshot failed): setup clones afresh, the
//     install runs again, and the round starts over as a fresh one (the whole task, no --continue).
//     Feed: "Sandbox restarted; starting round N again".
import type { Plan } from "../judge/judge";
import { type Relaunch, type RunHost, type Step, type StepCtx, enterStage, feed } from "./steps";

const SANDBOX_STEPS: ReadonlySet<Step> = new Set<Step>(["install", "launch", "wait", "review", "pr"]);

/** Recovers the sandbox if it was lost; true when it did (the next step is then armed). */
export async function recoverLostSandbox(h: RunHost, ctx: StepCtx, step: Step): Promise<boolean> {
  // A pushed PR step needs nothing from the sandbox.
  if (!SANDBOX_STEPS.has(step) || (step === "pr" && h.kv.get<boolean>("pushed"))) return false;
  const { run, sandbox } = ctx;
  const known = h.kv.get<number>("startCount");
  const { startCount } = await sandbox.start();
  if (known === undefined) h.kv.put("startCount", startCount);
  if (known === undefined || startCount <= known) return false;

  // Whatever ran in the old container went with it: the round's Pi, and so its token.
  const inFlight = h.kv.get<number>("launchedRound");
  h.kv.delete("roundToken");
  h.kv.delete("piPgid");
  h.kv.delete("launchedRound");
  // Not pushed (or this would have returned above): the commit went with Phil's repo; review makes the next.
  h.kv.delete("commitSha");
  const relaunch = h.kv.get<Relaunch>("relaunch");
  const round = inFlight ?? relaunch?.round ?? (step === "install" || step === "launch" ? run.round + 1 : run.round);

  const restored = await sandbox.restore();
  h.kv.put("startCount", (await sandbox.start()).startCount);
  if (!restored) {
    await feed(h, run, "phil", `Sandbox restarted; starting round ${round} again`);
    h.kv.put("relaunch", { round, fresh: true } satisfies Relaunch);
    // Recovery only runs from the install on, so the plan is there.
    h.kv.put("afterSetup", (h.kv.get<Plan>("plan")?.installCommand ? "install" : "launch") satisfies Step);
    if (run.stage === "review" || run.stage === "pr") await enterStage(h, run, "build");
    await h.next("setup");
    return true;
  }
  await feed(h, run, "phil", `Sandbox restarted; resuming round ${round}`);
  if (inFlight !== undefined) {
    h.kv.put("relaunch", { round: inFlight, fresh: false } satisfies Relaunch);
    await h.next("launch");
  } else if (step === "pr") {
    await enterStage(h, run, "review");
    await h.next("review");
  } else {
    await h.next(step);
  }
  return true;
}
