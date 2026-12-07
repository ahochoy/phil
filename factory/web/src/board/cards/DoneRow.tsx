import type { QueueItem } from "../../api";
import { safeHref } from "../../format";
import styles from "./Card.module.css";
import { CardNotes } from "./CardNotes";
import { prNumber } from "./ReviewCard";

/** A merged item: a dashed, quiet row with its title and PR number. */
export function DoneRow({ item, now, onOpen }: { item: QueueItem; now: number; onOpen(id: string): void }) {
  const number = prNumber(safeHref(item.run?.prUrl ?? ""));
  return (
    <article className={styles.doneRow}>
      <button type="button" className={styles.title} onClick={() => onOpen(item.id)}>
        {item.title}
      </button>
      {number !== null && <span className={styles.doneNumber}>#{number}</span>}
      <CardNotes item={item} now={now} />
    </article>
  );
}
