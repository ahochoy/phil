import { useState } from "react";
import { Link } from "react-router";
import type { QueueItem } from "../api";
import { COLUMN_LABEL, COLUMNS, type Column } from "../ui/columns";
import { StatusShape } from "../ui/StatusShape";
import { placeItems, type DoneWindow } from "./model";
import styles from "./StackedLanes.module.css";

/**
 * The board squeezed into one narrow pane, beside the chat and the agent sidebar: each column is a lane of
 * one-line rows, stacked in board order. Each lane header collapses its lane. The viewed item is outlined.
 * Done keeps to the board's Done window.
 */
export function StackedLanes({
  items,
  projectId,
  doneWindow,
  selectedItemId,
  onOpenItem,
}: {
  items: QueueItem[];
  projectId: string;
  doneWindow: DoneWindow;
  selectedItemId?: string;
  onOpenItem(id: string): void;
}) {
  const [collapsed, setCollapsed] = useState<Set<Column>>(() => new Set());
  const placed = placeItems(items, doneWindow, Date.now());
  const toggle = (column: Column) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(column)) next.delete(column);
      else next.add(column);
      return next;
    });

  return (
    <section aria-label="Board" className={styles.lanes}>
      <div className={styles.top}>
        <h2 className={styles.title}>Board</h2>
        <Link className={styles.full} to={`/projects/${encodeURIComponent(projectId)}`}>
          Full board
        </Link>
      </div>
      {COLUMNS.map((column) => {
        const open = !collapsed.has(column);
        const lane = placed[column];
        return (
          <div key={column} className={styles.lane}>
            <button type="button" className={styles.header} aria-expanded={open} onClick={() => toggle(column)}>
              <span aria-hidden="true" className={styles.shape}>
                <StatusShape column={column} size={10} />
              </span>
              {COLUMN_LABEL[column]}
              <span className={styles.count}>{lane.length}</span>
              <span aria-hidden="true" className={styles.sign}>
                {open ? "−" : "+"}
              </span>
            </button>
            {open && lane.length > 0 && (
              <ol aria-label={COLUMN_LABEL[column]} className={styles.rows}>
                {lane.map((item) => {
                  const current = item.id === selectedItemId;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className={current ? `${styles.row} ${styles.current}` : styles.row}
                        aria-current={current ? "true" : undefined}
                        onClick={() => onOpenItem(item.id)}
                      >
                        <span aria-hidden="true" className={styles.shape}>
                          <StatusShape column={column} size={10} />
                        </span>
                        <span className={styles.key}>{item.externalKey}</span>
                        <span className={column === "done" ? `${styles.rowTitle} ${styles.ended}` : styles.rowTitle}>{item.title}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        );
      })}
    </section>
  );
}
