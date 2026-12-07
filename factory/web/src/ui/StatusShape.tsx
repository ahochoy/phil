import type { ReactNode } from "react";
import { COLUMN_LABEL, type Column } from "./columns";
import styles from "./StatusShape.module.css";

// Shapes sit in a 14 x 14 box. The shape carries the meaning; the colour only supports it.
const SHAPE: Record<Column, (color: string) => ReactNode> = {
  incoming: (c) => <polygon points="3,1.5 12.5,7 3,12.5" style={{ fill: c }} />,
  next: (c) => <circle cx="7" cy="7" r="5" style={{ fill: "none", stroke: c, strokeWidth: 2 }} />,
  progress: (c) => <circle cx="7" cy="7" r="5.5" style={{ fill: c }} />,
  needs: (c) => <polygon points="7,1.5 13,12.5 1,12.5" style={{ fill: c }} />,
  review: (c) => <polygon points="1,1.5 13,1.5 7,12.5" style={{ fill: c }} />,
  done: (c) => <rect x="2" y="2" width="10" height="10" style={{ fill: c }} />,
};

const COLOR: Record<Column, string> = {
  incoming: "var(--gray)",
  next: "var(--blue)",
  progress: "var(--blue)",
  needs: "var(--red)",
  review: "var(--yellow)",
  done: "var(--done)",
};

/** `label` replaces the column's name where the same shape stands for something else (History's Failed). */
export function StatusShape({ column, size = 14, live = false, label }: { column: Column; size?: number; live?: boolean; label?: string }) {
  return (
    <svg
      role="img"
      aria-label={label ?? COLUMN_LABEL[column]}
      width={size}
      height={size}
      viewBox="0 0 14 14"
      className={live ? styles.live : styles.shape}
      data-motion={live ? "" : undefined}
    >
      {SHAPE[column](COLOR[column])}
    </svg>
  );
}
