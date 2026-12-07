import type { QueueItem } from "../api";
import { COLUMN_LABEL, COLUMNS, type Column } from "../ui/columns";
import { StatusShape } from "../ui/StatusShape";
import styles from "./BoardBar.module.css";

/**
 * A project's board in one line: a segment per column, sized by its count, and the legend with the counts
 * underneath. Columns with nothing in them are left out of both. The legend's shapes carry the meaning; the
 * segment colours (Next up as a blue outline, like its ring) only support it.
 */
export function BoardBar({ placed }: { placed: Record<Column, QueueItem[]> }) {
  const filled = COLUMNS.filter((column) => placed[column].length > 0);
  const total = filled.reduce((sum, column) => sum + placed[column].length, 0);
  const summary =
    total === 0
      ? "No items"
      : `${total} ${total === 1 ? "item" : "items"}: ${filled.map((c) => `${placed[c].length} ${COLUMN_LABEL[c].toLowerCase()}`).join(", ")}`;

  return (
    <div className={styles.wrap}>
      <div className={styles.bar} role="img" aria-label={summary}>
        {filled.map((column) => (
          <span key={column} className={`${styles.segment} ${styles[column]}`} style={{ flex: placed[column].length }} />
        ))}
      </div>
      {total > 0 && (
        <ul className={styles.legend} aria-label="Columns">
          {filled.map((column) => (
            <li key={column} className={styles.entry}>
              <StatusShape column={column} size={10} />
              {COLUMN_LABEL[column]}
              <span className={styles.count}>{placed[column].length}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
