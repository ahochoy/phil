import { useId } from "react";
import { COLUMN_LABEL, COLUMNS, type Column } from "../ui/columns";
import { StatusShape } from "../ui/StatusShape";
import styles from "./ColumnToolbar.module.css";
import { DONE_WINDOWS, type DoneWindow } from "./model";

/** One toggle per column (pressed while the column shows) and the Done window select. */
export function ColumnToolbar({
  hidden,
  onToggle,
  window,
  onWindow,
}: {
  hidden: Set<Column>;
  onToggle(column: Column): void;
  window: DoneWindow;
  onWindow(window: DoneWindow): void;
}) {
  const selectId = useId();
  return (
    <div className={styles.toolbar}>
      <div role="group" aria-label="Columns" className={styles.toggles}>
        {COLUMNS.map((column) => (
          <button
            key={column}
            type="button"
            className={styles.toggle}
            aria-pressed={!hidden.has(column)}
            title={`Show or hide ${COLUMN_LABEL[column]}`}
            onClick={() => onToggle(column)}
          >
            <span aria-hidden="true" className={styles.shape}>
              <StatusShape column={column} size={12} />
            </span>
            {COLUMN_LABEL[column]}
          </button>
        ))}
      </div>
      <div className={styles.window}>
        <label htmlFor={selectId}>Show done from</label>
        <select id={selectId} className={styles.select} value={window} onChange={(e) => onWindow(e.currentTarget.value as DoneWindow)}>
          {DONE_WINDOWS.map((w) => (
            <option key={w.value} value={w.value}>
              {w.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
