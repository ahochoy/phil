import { type ReactNode, useId, useMemo, useState } from "react";
import type { ItemDetailResponse, ModelCall, PastRun } from "../api";
import { formatCost, formatDuration, formatPath, formatTime } from "../format";
import { Button } from "../ui/Button";
import styles from "./ItemDetails.module.css";

function perStep(calls: ModelCall[]) {
  const steps = new Map<string, { step: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>();
  for (const call of calls) {
    const row = steps.get(call.step) ?? { step: call.step, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    row.calls += 1;
    row.inputTokens += call.inputTokens;
    row.outputTokens += call.outputTokens;
    row.costUsd += call.costUsd;
    steps.set(call.step, row);
  }
  return [...steps.values()];
}

function attemptLine(past: PastRun): string {
  return [
    `Attempt ${past.attempt}`,
    past.status,
    past.outcome,
    formatCost(past.spentUsd),
    past.startedAt !== null && past.endedAt !== null ? formatDuration(past.endedAt - past.startedAt) : null,
  ]
    .filter((part) => part !== null && part !== "")
    .join(" · ");
}

type Props = {
  detail: ItemDetailResponse;
  onRetrySync(): void;
  syncBusy: boolean;
  syncError?: string;
};

/**
 * Everything else about the item, collapsed until asked for: its state and triage path, why it took that
 * path, open questions, failed ticket updates (with Retry sync), earlier attempts, model calls by step and
 * the item's events.
 */
export function ItemDetails({ detail, onRetrySync, syncBusy, syncError }: Props) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const { item, events, runs, sync, modelCalls } = detail;
  const steps = useMemo(() => perStep(modelCalls), [modelCalls]);

  return (
    <section className={styles.details}>
      <h3 className={styles.heading}>
        <button type="button" className={styles.toggle} aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((o) => !o)}>
          <span aria-hidden="true" className={styles.chevron}>
            {open ? "−" : "+"}
          </span>
          Details
        </button>
      </h3>
      {open && (
        <div id={bodyId} className={styles.body}>
          <dl className={styles.facts}>
            <div>
              <dt>State</dt>
              <dd>{item.state.replace("_", " ")}</dd>
            </div>
            <div>
              <dt>Path</dt>
              <dd>{formatPath(item.path)}</dd>
            </div>
            <div>
              <dt>Item cost</dt>
              <dd>{formatCost(item.costUsd)}</dd>
            </div>
            <div>
              <dt>Last activity</dt>
              <dd>{formatTime(item.updatedAt)}</dd>
            </div>
          </dl>

          {item.pathReasons.length > 0 && (
            <Block title="Path reasons">
              <ul className={styles.bullets}>
                {item.pathReasons.map((reason, i) => (
                  <li key={i}>{reason}</li>
                ))}
              </ul>
            </Block>
          )}

          {item.openQuestions.length > 0 && (
            <Block title="Open questions">
              <ul className={styles.bullets}>
                {item.openQuestions.map((question, i) => (
                  <li key={i}>{question}</li>
                ))}
              </ul>
            </Block>
          )}

          {sync.state === "failed" && (
            <Block title="Failed ticket updates">
              <ul aria-label="Failed ticket updates" className={styles.plain}>
                {sync.failed.map((update) => (
                  <li key={update.id}>{`${update.kind.replaceAll("_", " ")}: ${update.lastError ?? "no error recorded"}`}</li>
                ))}
              </ul>
              <div>
                <Button variant="outline" disabled={syncBusy} aria-busy={syncBusy} onClick={onRetrySync}>
                  Retry sync
                </Button>
              </div>
              {syncError && (
                <p role="alert" className={styles.error}>
                  {syncError}
                </p>
              )}
            </Block>
          )}

          {runs.length > 0 && (
            <Block title="Earlier attempts">
              <ul aria-label="Earlier attempts" className={styles.plain}>
                {runs.map((past) => (
                  <li key={past.id}>{attemptLine(past)}</li>
                ))}
              </ul>
            </Block>
          )}

          <Block title="Cost by step">
            {steps.length === 0 ? (
              <p className={styles.empty}>No model calls yet.</p>
            ) : (
              <div className={styles.scroll}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Step</th>
                      <th scope="col">Calls</th>
                      <th scope="col">Input tokens</th>
                      <th scope="col">Output tokens</th>
                      <th scope="col">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {steps.map((row) => (
                      <tr key={row.step}>
                        <td>{row.step}</td>
                        <td>{row.calls}</td>
                        <td>{row.inputTokens}</td>
                        <td>{row.outputTokens}</td>
                        <td>{formatCost(row.costUsd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Block>

          <Block title="Events">
            {events.length === 0 ? (
              <p className={styles.empty}>No events yet.</p>
            ) : (
              <ul aria-label="Events" className={styles.events}>
                {events.map((event) => (
                  <li key={event.id}>
                    <span className={styles.eventKind}>{event.kind}</span> <span className={styles.eventTime}>{formatTime(event.at)}</span>
                    <pre className={styles.eventDetail}>{JSON.stringify(event.detail)}</pre>
                  </li>
                ))}
              </ul>
            )}
          </Block>
        </div>
      )}
    </section>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={styles.block}>
      <h4 className={styles.blockTitle}>{title}</h4>
      {children}
    </div>
  );
}
