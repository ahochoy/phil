import type { ReactNode } from "react";
import { COLUMN_LABEL, type Column as ColumnName } from "../ui/columns";
import { StatusShape } from "../ui/StatusShape";
import styles from "./Column.module.css";

function CollapseIcon() {
  return (
    <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
      <path d="M9 6l-4 6 4 6M15 6l4 6-4 6" />
    </svg>
  );
}

/**
 * One board column: its shape, name and count, and a collapse button. Collapsed, it is a 44 px strip with
 * the shape, the count and the rotated name; clicking the strip expands it again.
 */
export function Column({
  column,
  count,
  countLabel,
  collapsed,
  onToggle,
  children,
}: {
  column: ColumnName;
  count: number;
  /** Shown in place of the bare count, as Done's "4 · 3 days". */
  countLabel?: string;
  collapsed: boolean;
  onToggle(): void;
  children: ReactNode;
}) {
  const label = COLUMN_LABEL[column];
  if (collapsed) {
    return (
      <button type="button" className={styles.strip} aria-label={`Expand ${label}`} aria-expanded={false} onClick={onToggle}>
        <span aria-hidden="true" className={styles.shape}>
          <StatusShape column={column} size={12} />
        </span>
        <span className={styles.stripCount}>{count}</span>
        <span className={styles.stripName}>{label}</span>
      </button>
    );
  }
  return (
    <section aria-label={label} className={styles.column}>
      <h2 className={styles.heading}>
        <span aria-hidden="true" className={styles.shape}>
          <StatusShape column={column} size={12} />
        </span>
        {label}
        <span className={styles.count}>{countLabel ?? count}</span>
        <button type="button" className={styles.collapse} aria-label={`Collapse ${label}`} aria-expanded={true} title="Collapse" onClick={onToggle}>
          <CollapseIcon />
        </button>
      </h2>
      {children}
    </section>
  );
}
