import type { ReactNode } from "react";
import { Link, NavLink } from "react-router";
import { Breadcrumbs, type Crumb } from "./Breadcrumbs";
import styles from "./Header.module.css";
import { Logo } from "./Logo";

const NAV = [
  { label: "Home", to: "/", end: true },
  { label: "Projects", to: "/projects", end: false },
  { label: "History", to: "/history", end: false },
];

function GearIcon() {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h0a1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
    </svg>
  );
}

/**
 * The logo, then the main nav (or breadcrumbs on a project screen). The right side holds the
 * `headerRight` slot, then the settings gear.
 */
export function Header({ crumbs, headerRight }: { crumbs?: Crumb[]; headerRight?: ReactNode }) {
  return (
    <header className={styles.header}>
      <div className={styles.left}>
        <Logo />
        {crumbs ? (
          <Breadcrumbs crumbs={crumbs} />
        ) : (
          <nav aria-label="Main" className={styles.nav}>
            {NAV.map((entry) => (
              <NavLink key={entry.to} to={entry.to} end={entry.end} className={({ isActive }) => (isActive ? `${styles.navLink} ${styles.active}` : styles.navLink)}>
                {entry.label}
              </NavLink>
            ))}
          </nav>
        )}
      </div>
      <div className={styles.right}>
        {headerRight}
        <Link to="/settings/budget" aria-label="Settings" className={styles.gear}>
          <GearIcon />
        </Link>
      </div>
    </header>
  );
}
