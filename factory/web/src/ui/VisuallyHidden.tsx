import type { ReactNode } from "react";
import styles from "./VisuallyHidden.module.css";

/** Text read by screen readers but not drawn. `as="h1"` gives a page a heading only screen readers need. */
export function VisuallyHidden({ children, as: Tag = "span" }: { children: ReactNode; as?: "span" | "h1" }) {
  return <Tag className={styles.hidden}>{children}</Tag>;
}
