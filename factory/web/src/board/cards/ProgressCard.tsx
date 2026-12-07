import { useEffect, useState } from "react";
import type { QueueItem } from "../../api";
import { STAGE_LABEL } from "../../format";
import { Button } from "../../ui/Button";
import type { LiveLine } from "../useLiveLines";
import styles from "./Card.module.css";
import { CardNotes } from "./CardNotes";

const pad = (n: number) => String(n).padStart(2, "0");

/** "14:32", or "1:05:09" past an hour. */
function formatTimer(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** "9:05": the feed's time column, in the browser's time. */
function formatFeedTime(at: number): string {
  const d = new Date(at);
  return `${d.getHours()}:${pad(d.getMinutes())}`;
}

/** The current time, moving every second while `ticking`. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return ticking ? now : Date.now();
}

/** What the run is doing, when its feed has nothing to say. */
function statusLine(item: QueueItem): string {
  const run = item.run;
  if (!run) return "Waiting for the build to start";
  if (run.status === "queued") return "Waiting for its turn";
  if (run.status === "held") return "Held while the project is paused";
  return `${STAGE_LABEL[run.stage]} stage`;
}

/**
 * An agent run. Collapsed it shows the ticket, a running timer, the agent and the latest feed line; the first
 * click opens the last few steps and Open feed, which opens the agent sidebar.
 */
export function ProgressCard({
  item,
  lines,
  selected,
  onOpen,
}: {
  item: QueueItem;
  lines: LiveLine[];
  selected: boolean;
  onOpen(id: string): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const run = item.run;
  const running = run?.status === "running";
  const now = useNow(running && run.startedAt !== null);
  const timer = run?.startedAt != null ? formatTimer((run.endedAt ?? now) - run.startedAt) : null;
  const latest = lines.at(-1);
  const classes = [styles.card, (expanded || selected) && styles.live].filter(Boolean).join(" ");

  return (
    <article className={classes}>
      <button type="button" className={styles.toggle} aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
        <span className={styles.row}>
          <span className={styles.key}>{item.externalKey}</span>
          {timer && <span className={styles.timer}>{timer}</span>}
        </span>
        <span className={styles.toggleTitle}>{item.title}</span>
      </button>
      <div className={styles.row}>
        <span className={styles.agent}>
          <span className={styles.agentMark}>π</span>Pi
        </span>
        {expanded && (
          <Button variant="outline" className={styles.openFeed} onClick={() => onOpen(item.id)}>
            Open feed
          </Button>
        )}
      </div>
      {expanded ? (
        lines.length > 0 ? (
          <ol className={styles.feed} aria-label="Last steps">
            {lines.map((line, index) => {
              const isNow = running && index === lines.length - 1;
              return (
                <li key={`${line.at}-${index}`} className={isNow ? `${styles.feedLine} ${styles.feedNow}` : styles.feedLine}>
                  <span className={styles.feedTime}>{isNow ? "now" : formatFeedTime(line.at)}</span>
                  {isNow ? (
                    <span className={styles.feedNowText}>
                      <span aria-hidden="true" data-motion="" className={`${styles.dot} ${styles.blink}`} />
                      {line.text}
                    </span>
                  ) : (
                    <span>{line.text}</span>
                  )}
                </li>
              );
            })}
          </ol>
        ) : (
          <span className={styles.liveLine}>{statusLine(item)}</span>
        )
      ) : (
        <span className={styles.liveLine}>
          {running && <span aria-hidden="true" data-motion="" className={`${styles.dot} ${styles.blink}`} />}
          {latest ? latest.text : statusLine(item)}
        </span>
      )}
      <CardNotes item={item} now={now} />
    </article>
  );
}
