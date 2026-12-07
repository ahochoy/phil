import type { ComponentProps } from "react";
import { Link } from "react-router";
import { ProjectIcon, type IconName } from "../ui/ProjectIcon";
import styles from "./Breadcrumbs.module.css";

export type Crumb = { label: string; to?: string; icon?: IconName; iconTone?: ComponentProps<typeof ProjectIcon>["tone"] };

/** `Projects / ◆ Householder`. The last crumb is the current page; earlier ones link when they have a `to`. */
export function Breadcrumbs({ crumbs }: { crumbs: Crumb[] }) {
  return (
    <nav aria-label="Breadcrumb">
      <ol className={styles.list}>
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1;
          const content = (
            <>
              {crumb.icon ? <ProjectIcon name={crumb.icon} tone={crumb.iconTone ?? "default"} /> : null}
              {crumb.label}
            </>
          );
          return (
            <li key={`${index}-${crumb.label}`} className={styles.item}>
              <span aria-hidden="true" className={styles.separator}>
                /
              </span>
              {crumb.to && !last ? (
                <Link to={crumb.to} className={styles.link}>
                  {content}
                </Link>
              ) : (
                <span aria-current={last ? "page" : undefined} className={last ? styles.current : styles.link}>
                  {content}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
