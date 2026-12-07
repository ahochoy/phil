// A lost sandbox. The container can restart on a fresh disk at any time (a crash, a deploy, a paused
// run's sandbox sleeping past its inactivity timeout): the agent's tree, Phil's bare repo and Pi's
// session are gone. SandboxClient.start() reports it as a higher start count than the run last saw.
//
// Before each step that needs the sandbox's state, the run agent checks. When the disk is new:
//   - with a snapshot of the last finished round (taken after each round, steps.ts wait): it is
//     restored. A round that was in flight runs again with --continue (Pi's session after the round
//     before it is back), with the prompt it had and a fresh round token; a review or PR not yet pushed
//     is reviewed again (the reviewed tree was recorded after the snapshot); otherwise the step carries
//     on. Feed: "Sandbox restarted; resuming round N".
//   - without one (nothing finished a round yet, or the last snapshot failed): setup clones afresh, the
//     install runs again, and the round starts over as a fresh one (the whole task, no --continue).
//     Feed: "Sandbox restarted; starting round N again".
//
// Replay-safe: what recovery will do is decided and recorded (kv `recovering`) in one synchronous write
// with clearing the old round, before anything is awaited; a replay carries on from that record. The
// new start count is stored last, together with the outcome (relaunch, next step), so a crash anywhere
// before it leads back here, never to a step running on an empty disk.
import type { Plan } from "../judge/judge";
import { type Relaunch, type RunHost, type Step, type StepCtx, enterStage, feed } from "./steps";

const SANDBOX_STEPS: ReadonlySet<Step> = new Set<Step>(["install", "launch", "wait", "review", "pr"]);

/** A recovery under way: the step that found the sandbox lost, the round concerned, and progress. */
type Recovering = { step: Step; round: number; inFlight: boolean; fed: boolean };

/** Recovers the sandbox if it was lost; true when it did (the next step is then armed). */
export async function recoverLostSandbox(h: RunHost, ctx: StepCtx, step: Step): Promise<boolean> {
  const { run, sandbox } = ctx;
  let r = h.kv.get<Recovering>("recovering");
  if (!r) {
    // A pushed PR step needs nothing from the sandbox.
    if (!SANDBOX_STEPS.has(step) || (step === "pr" && h.kv.get<boolean>("pushed"))) return false;
    const known = h.kv.get<number>("startCount");
    const { startCount } = await sandbox.start();
    if (known === undefined) h.kv.put("startCount", startCount);
    if (known === undefined || startCount <= known) return false;
    // Whatever ran in the old container went with it: the round's Pi, and so its token; and, not pushed
    // (or this would have returned above), the commit, with Phil's repo.
    const inFlight = h.kv.get<number>("launchedRound");
    const relaunch = h.kv.get<Relaunch>("relaunch");
    r = {
      step,
      round: inFlight ?? relaunch?.round ?? (step === "install" || step === "launch" ? run.round + 1 : run.round),
      inFlight: inFlight !== undefined,
      fed: false,
    };
    h.kv.put("recovering", r);
    for (const key of ["roundToken", "piPgid", "launchedRound", "commitSha"]) h.kv.delete(key);
  }

  // Only a snapshot of the last finished round brings back what this round needs.
  const lastFinished = r.inFlight ? r.round - 1 : run.round;
  const restored = h.kv.get<number>("snapshotRound") === lastFinished && (await sandbox.restore());
  const startCount = (await sandbox.start()).startCount;
  if (!r.fed) {
    await feed(h, run, "phil", restored ? `Sandbox restarted; resuming round ${r.round}` : `Sandbox restarted; starting round ${r.round} again`);
    r = { ...r, fed: true };
    h.kv.put("recovering", r);
  }

  let next: Step;
  // A revision's empty commit has no round or review: a fresh setup (which records the tree again)
  // goes straight back to the push.
  const emptyCommit = run.kind === "revision" && h.kv.get<{ emptyCommit: boolean }>("revision")?.emptyCommit === true;
  if (emptyCommit) {
    h.kv.put("afterSetup", "pr" satisfies Step);
    h.kv.put("startCount", startCount);
    h.kv.delete("recovering");
    await h.next("setup");
    return true;
  }
  if (!restored) {
    if (run.stage === "review" || run.stage === "pr") await enterStage(h, run, "build");
    next = "setup";
  } else if (r.inFlight) {
    next = "launch";
  } else if (r.step === "pr") {
    await enterStage(h, run, "review");
    next = "review";
  } else {
    next = r.step;
  }
  // The outcome, in one synchronous write: what runs again, the start count now seen, the step.
  if (!restored) {
    h.kv.put("relaunch", { round: r.round, fresh: true } satisfies Relaunch);
    // Recovery only runs from the install on, so the plan is there.
    h.kv.put("afterSetup", (h.kv.get<Plan>("plan")?.installCommand ? "install" : "launch") satisfies Step);
  } else if (r.inFlight) {
    h.kv.put("relaunch", { round: r.round, fresh: false } satisfies Relaunch);
  }
  h.kv.put("startCount", startCount);
  h.kv.delete("recovering");
  await h.next(next);
  return true;
}
