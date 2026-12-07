import { Textarea, TextInput } from "@mantine/core";
import { useState } from "react";
import { type ItemDetailResponse, type Run, WORKING_STATES } from "../api";
import { formatUsd, isLiveRun } from "../format";
import { Button } from "../ui/Button";
import type { Area, Steer } from "./AgentSidebar";
import styles from "./SidebarActions.module.css";

type Props = {
  detail: ItemDetailResponse;
  steer: Steer;
  busy: Area | null;
  errors: Partial<Record<Area, string>>;
  /** Shows a message beside `area` without sending anything (an amount that can't be a budget). */
  onInvalid(area: Area, message: string): void;
  onStop(): void;
};

/**
 * What can be done for the item now, each only when the factory allows it: answer the run's question (or
 * raise its budget), nudge the agent, start the build, retry, retry ticket sync, and stop. There is no
 * Pause: no verb backs it. The boxes scroll with the sidebar; the row of buttons under them stays pinned
 * to the bottom of the view, so Stop and the others are always in reach.
 */
export function SidebarActions({ detail, steer, busy, errors, onInvalid, onStop }: Props) {
  const [answer, setAnswer] = useState("");
  const [budget, setBudget] = useState("");
  const [nudge, setNudge] = useState("");
  const [retryNote, setRetryNote] = useState("");
  const { item, run } = detail;

  const live = run !== null && isLiveRun(run.status);
  const askingBudget = run?.status === "needs_you" && run.questionKind === "budget";
  const factoryPaused = run?.status === "needs_you" && run.questionKind === "factory_budget";
  const asking = run?.status === "needs_you" && !factoryPaused;
  const canStart = item.state === "ready" && item.buildQueuedAt === null && !live;
  // What the server will take (retryBuild): a failed or stopped item, one paused on its budget, or an item
  // whose PR the server checks was closed unmerged. A ready item is already queued; a dropped one is done.
  const prOpen = item.state === "pr_open";
  const canRetry = run !== null && (item.state === "failed" || item.state === "stopped" || prOpen || askingBudget);
  // A run that never started has no agent to take a nudge yet; a factory budget pause holds it back too.
  const nudgeable = live && run.startedAt !== null && !factoryPaused;
  // Any item Phil is working on can be stopped, whether or not a build is running.
  const canStop = WORKING_STATES.includes(item.state);
  // Ticket updates the factory gave up on can be sent again.
  const canSync = detail.sync.state === "failed";

  function raiseBudget(current: Run) {
    const usd = Number(budget);
    if (budget.trim() === "" || !Number.isFinite(usd) || usd <= current.spentUsd) {
      onInvalid("budget", `Enter an amount above the ${formatUsd(current.spentUsd)} spent so far.`);
      return;
    }
    void steer("budget", "budget", { usd }).then((ok) => ok && setBudget(""));
  }

  const hasInputs = asking || nudgeable || canRetry;
  const hasButtons = canStart || canRetry || canStop || canSync;

  return (
    <>
      {hasInputs && (
        <div className={styles.inputs}>
          {asking && run && (
            <div className={styles.question}>
              <p className={styles.questionText}>
                <span aria-hidden="true" className={styles.mark}>
                  ▲
                </span>
                {run.question}
              </p>
              {askingBudget ? (
                <div className={styles.inline}>
                  <TextInput
                    className={styles.grow}
                    label="New budget (USD)"
                    inputMode="decimal"
                    value={budget}
                    onChange={(e) => setBudget(e.currentTarget.value)}
                    error={errors.budget}
                  />
                  <Button variant="primary" disabled={busy === "budget"} aria-busy={busy === "budget"} onClick={() => raiseBudget(run)}>
                    Raise budget
                  </Button>
                </div>
              ) : (
                <>
                  <Textarea label="Your answer" rows={3} resize="vertical" value={answer} onChange={(e) => setAnswer(e.currentTarget.value)} />
                  <div>
                    <Button
                      variant="primary"
                      disabled={busy === "answer" || answer.trim() === ""}
                      aria-busy={busy === "answer"}
                      onClick={() => void steer("answer", "answer", { text: answer }).then((ok) => ok && setAnswer(""))}
                    >
                      Answer
                    </Button>
                  </div>
                </>
              )}
              {errors.answer && (
                <p role="alert" className={styles.error}>
                  {errors.answer}
                </p>
              )}
            </div>
          )}

          {nudgeable && (
            <div className={styles.stack}>
              <Textarea label="Nudge" rows={2} resize="vertical" value={nudge} onChange={(e) => setNudge(e.currentTarget.value)} error={errors.nudge} />
              <div>
                <Button
                  variant="outline"
                  disabled={busy === "nudge" || nudge.trim() === ""}
                  aria-busy={busy === "nudge"}
                  onClick={() => void steer("nudge", "nudge", { text: nudge }).then((ok) => ok && setNudge(""))}
                >
                  Send
                </Button>
              </div>
            </div>
          )}

          {canRetry && (
            <div className={styles.stack}>
              <TextInput label="Retry note (optional)" value={retryNote} onChange={(e) => setRetryNote(e.currentTarget.value)} />
              {prOpen && <p className={styles.hint}>Close the PR first, then retry</p>}
            </div>
          )}
        </div>
      )}

      {hasButtons && (
        <div className={styles.bar}>
          <div className={styles.buttons}>
            {canSync && (
              <Button variant="outline" className={styles.wide} disabled={busy === "sync"} aria-busy={busy === "sync"} onClick={() => void steer("sync", "sync")}>
                Retry sync
              </Button>
            )}
            {canStart && (
              <Button variant="primary" className={styles.wide} disabled={busy === "control"} aria-busy={busy === "control"} onClick={() => void steer("control", "start")}>
                Start build
              </Button>
            )}
            {canRetry && (
              <Button
                variant="outline"
                className={styles.wide}
                disabled={busy === "control"}
                aria-busy={busy === "control"}
                onClick={() => void steer("control", "retry", retryNote.trim() ? { note: retryNote.trim() } : {}).then((ok) => ok && setRetryNote(""))}
              >
                Retry
              </Button>
            )}
            {canStop && (
              <Button variant="danger" className={`${styles.wide} ${styles.stop}`} onClick={onStop}>
                Stop
              </Button>
            )}
          </div>
          {errors.sync && (
            <p role="alert" className={styles.error}>
              {errors.sync}
            </p>
          )}
          {errors.control && (
            <p role="alert" className={styles.error}>
              {errors.control}
            </p>
          )}
        </div>
      )}
    </>
  );
}
