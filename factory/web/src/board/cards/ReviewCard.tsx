import type { QueueItem } from "../../api";
import { safeHref } from "../../format";
import styles from "./Card.module.css";
import { CardNotes } from "./CardNotes";

/** The PR number from a GitHub pull request URL, or null for anything else. */
export function prNumber(url: string | null | undefined): number | null {
  const match = url ? /\/pull\/(\d+)(?:[/?#]|$)/.exec(url) : null;
  return match ? Number(match[1]) : null;
}

/** A PR waiting on review: the ticket, the title and the PR link. Check status isn't known, so it isn't shown. */
export function ReviewCard({
  item,
  now,
  selected,
  onOpen,
}: {
  item: QueueItem;
  now: number;
  selected: boolean;
  onOpen(id: string): void;
}) {
  const href = safeHref(item.run?.prUrl ?? "");
  const number = prNumber(href);
  const label = `${item.run?.draft ? "Draft PR" : "PR"}${number === null ? "" : ` #${number}`}`;
  return (
    <article className={selected ? `${styles.card} ${styles.selected}` : styles.card}>
      <span className={styles.key}>{item.externalKey}</span>
      <button type="button" className={styles.title} onClick={() => onOpen(item.id)}>
        {item.title}
      </button>
      {href && (
        <a className={styles.prLink} href={href} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
      )}
      <CardNotes item={item} now={now} />
    </article>
  );
}
