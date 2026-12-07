import type { QueueItem } from "../../api";
import { formatDuration } from "../../format";
import styles from "./Card.module.css";

/**
 * The small notes any card can carry, as the old queue showed them: why the factory budget holds the item,
 * ticket updates that are retrying or given up on, and a run that has gone quiet. Nothing when all is well.
 */
export function CardNotes({ item, now }: { item: QueueItem; now: number }) {
  const run = item.run;
  const quiet = run?.stuck && !run.needsYou ? formatDuration(now - (run.lastActivityAt ?? run.startedAt ?? now)) : null;
  if (!item.budgetReason && item.syncState !== "failed" && item.syncState !== "retrying" && quiet === null) return null;
  return (
    <ul className={styles.notes}>
      {item.budgetReason && <li>{item.budgetReason}</li>}
      {item.syncState === "failed" && <li className={styles.warn}>Ticket sync failed</li>}
      {item.syncState === "retrying" && <li>Ticket sync retrying</li>}
      {quiet !== null && <li className={styles.warn}>{`Stuck? No activity for ${quiet}.`}</li>}
    </ul>
  );
}
