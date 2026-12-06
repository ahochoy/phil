import styles from "./DotGrid.module.css";

/** The drifting dot grid behind a full screen. The parent must be positioned and `isolation: isolate`. */
export function DotGrid() {
  return <div aria-hidden="true" className={styles.grid} data-motion="" />;
}
