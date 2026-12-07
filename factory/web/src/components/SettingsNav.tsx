import { Link } from "react-router";
import styles from "./SettingsLayout.module.css";

const PAGES = [
  { key: "budget", label: "Budget", to: "/settings/budget" },
  { key: "notifications", label: "Notifications", to: "/settings/notifications" },
] as const;

/** The settings screens' left nav: the two pages that exist, one click apart. */
export function SettingsNav({ current }: { current: (typeof PAGES)[number]["key"] }) {
  return (
    <nav aria-label="Settings sections" className={styles.nav}>
      <span className={styles.navTitle}>Settings</span>
      {PAGES.map((page) => (
        <Link key={page.key} to={page.to} className={styles.navLink} aria-current={page.key === current ? "page" : undefined}>
          {page.label}
        </Link>
      ))}
    </nav>
  );
}
