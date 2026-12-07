import type { Run, RunStage } from "../api";
import { formatDuration, STAGE_LABEL } from "../format";
import { VisuallyHidden } from "../ui/VisuallyHidden";
import styles from "./PlanBar.module.css";

const STEPS: RunStage[] = ["setup", "plan", "build", "review", "pr"];

type StepState = "done" | "current" | "ended" | "todo";

function stepStates(run: Run | null): StepState[] {
  if (!run) return STEPS.map(() => "todo");
  if (run.status === "pr_open") return STEPS.map(() => "done");
  const at = STEPS.indexOf(run.stage);
  const ended = run.status === "failed" || run.status === "stopped";
  return STEPS.map((_, i) => (i < at ? "done" : i > at ? "todo" : ended ? "ended" : "current"));
}

/**
 * A run's five steps, one per RunStage. Done steps are blue, the current one pulses, and the step a failed or
 * stopped run ended in is red. A done step shows how long it took when the run timed it.
 */
export function PlanBar({ run }: { run: Run | null }) {
  const states = stepStates(run);
  return (
    <ol aria-label="Plan" className={styles.plan}>
      {STEPS.map((stage, i) => {
        const state = states[i];
        const time = run?.stageTimes[stage];
        const took = state === "done" && time?.end !== undefined ? formatDuration(time.end - time.start) : null;
        return (
          <li key={stage} className={`${styles.step} ${styles[state]}`} aria-current={state === "current" ? "step" : undefined}>
            <span aria-hidden="true" data-motion={state === "current" ? "" : undefined} className={styles.bar} />
            <span className={styles.label}>
              {state === "ended" && <span aria-hidden="true">✕ </span>}
              {STAGE_LABEL[stage]}
              {state === "done" && <VisuallyHidden>done</VisuallyHidden>}
              {state === "ended" && <VisuallyHidden>{run?.status}</VisuallyHidden>}
            </span>
            {took && <span className={styles.took}>{took}</span>}
          </li>
        );
      })}
    </ol>
  );
}
