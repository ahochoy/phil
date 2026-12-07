import type { ReactNode } from "react";
import { SettingsNav } from "./SettingsNav";
import styles from "./SettingsLayout.module.css";

/** A settings page: the left nav, then a heading and lead over the page's cards. */
export function SettingsLayout({ current, title, lead, children }: { current: "budget" | "notifications"; title: string; lead: string; children: ReactNode }) {
  return (
    <div className={styles.layout}>
      <SettingsNav current={current} />
      <div className={styles.content}>
        <div className={styles.intro}>
          <h1 className={styles.title}>{title}</h1>
          <p className={styles.lead}>{lead}</p>
        </div>
        {children}
      </div>
    </div>
  );
}
