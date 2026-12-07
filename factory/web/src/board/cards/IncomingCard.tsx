import type { QueueItem } from "../../api";
import { Button } from "../../ui/Button";
import styles from "./Card.module.css";
import { CardNotes } from "./CardNotes";
import { useSteer } from "./useSteer";

const SOURCE_LABEL = { linear: "Linear", github: "GitHub" } as const;
const STATE_LABEL: Partial<Record<QueueItem["state"], string>> = { triaging: "triaging", checking: "checking", ready: "ready" };

/** A ticket Phil has taken in. A ready one that isn't queued yet offers Queue, which starts it (the `start` verb). */
export function IncomingCard({
  item,
  now,
  selected,
  onOpen,
  onChanged,
}: {
  item: QueueItem;
  now: number;
  selected: boolean;
  onOpen(id: string): void;
  onChanged?(): void;
}) {
  const { busy, error, steer } = useSteer(item.id, onChanged);
  const canQueue = item.state === "ready" && item.buildQueuedAt === null;
  return (
    <article className={selected ? `${styles.card} ${styles.selected}` : styles.card}>
      <span className={styles.key}>{item.externalKey}</span>
      <button type="button" className={styles.title} onClick={() => onOpen(item.id)}>
        {item.title}
      </button>
      <div className={styles.row}>
        <span className={styles.meta}>
          {SOURCE_LABEL[item.sourceKind]} · {STATE_LABEL[item.state] ?? item.state}
        </span>
        {canQueue && (
          <Button variant="outline" className={styles.small} disabled={busy} onClick={() => void steer("start")}>
            Queue
          </Button>
        )}
      </div>
      {error && <p className={styles.error}>{error}</p>}
      <CardNotes item={item} now={now} />
    </article>
  );
}
