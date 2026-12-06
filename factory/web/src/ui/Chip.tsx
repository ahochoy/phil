import type { ReactNode } from "react";
import styles from "./Chip.module.css";

export function Chip({ tone, children }: { tone: "needs" | "review" | "outline" | "neutral"; children: ReactNode }) {
  return <span className={`${styles.chip} ${styles[tone]}`}>{children}</span>;
}
