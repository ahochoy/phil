import type { QueueItem } from "../../api";
import styles from "./Card.module.css";
import { CardNotes } from "./CardNotes";

/** One place in the build order. The first is the one the factory starts next. */
export function NextUpRow({
  item,
  position,
  now,
  onOpen,
}: {
  item: QueueItem;
  position: number;
  now: number;
  onOpen(id: string): void;
}) {
  const first = position === 1;
  return (
    <li className={first ? `${styles.nextRow} ${styles.first}` : styles.nextRow}>
      <span className={styles.order}>{position}</span>
      <span className={styles.nextBody}>
        <button type="button" className={styles.title} onClick={() => onOpen(item.id)}>
          {item.title}
        </button>
        <span className={styles.nextMeta}>{first ? `${item.externalKey} · Starts next` : item.externalKey}</span>
        <CardNotes item={item} now={now} />
      </span>
    </li>
  );
}
