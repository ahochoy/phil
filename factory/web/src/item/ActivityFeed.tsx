import { useLayoutEffect, useRef } from "react";
import type { RunEvent } from "../api";
import { formatFeedTime } from "../format";
import { VisuallyHidden } from "../ui/VisuallyHidden";
import styles from "./ActivityFeed.module.css";

/** Each kind of line has its mark; a kind the page doesn't know gets a plain dot. */
const MARK: Record<string, { mark: string; spoken: string; className: string }> = {
  phil: { mark: "φ", spoken: "Phil", className: styles.phil },
  agent: { mark: "◇", spoken: "Agent", className: styles.agent },
  error: { mark: "▲", spoken: "Error", className: styles.error },
  user: { mark: "you", spoken: "You", className: styles.user },
  ticket: { mark: "#", spoken: "Ticket", className: styles.ticket },
};
const OTHER = { mark: "·", spoken: "", className: styles.agent };

/**
 * The run's feed: time, a mark for who or what the line is from, and the text. While the run is active the
 * newest line is labelled "now". The newest line stays in view for someone already looking at the bottom.
 */
export function ActivityFeed({ lines, trimmed, active }: { lines: RunEvent[]; trimmed: boolean; active: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useLayoutEffect(() => {
    const el = box.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  if (lines.length === 0) return <p className={styles.empty}>No activity yet.</p>;

  return (
    // It scrolls on its own, so it takes focus: a keyboard can then scroll it with the arrow keys.
    <div
      ref={box}
      className={styles.box}
      tabIndex={0}
      role="region"
      aria-label="Activity"
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {trimmed && <p className={styles.trimmed}>Older lines hidden</p>}
      <ol aria-label="Activity feed" className={styles.feed}>
        {lines.map((line, index) => {
          const isNow = active && index === lines.length - 1;
          const { mark, spoken, className } = MARK[line.kind] ?? OTHER;
          return (
            <li key={line.id} className={[styles.line, line.kind === "user" && styles.fromYou, line.kind === "error" && styles.errorLine, isNow && styles.now].filter(Boolean).join(" ")}>
              <span className={styles.time}>{isNow ? "now" : formatFeedTime(line.at)}</span>
              <span aria-hidden="true" className={`${styles.mark} ${className}`}>
                {mark}
              </span>
              <span className={styles.text}>
                {spoken && <VisuallyHidden>{`${spoken}: `}</VisuallyHidden>}
                {line.text}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
