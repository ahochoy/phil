import { Link } from "react-router";
import type { Project, QueueItem, SourceKind } from "../api";
import { boardColumn, DEFAULT_DONE_WINDOW, placeItems, projectChip, projectTone } from "../board/model";
import { formatRelative, formatUsd } from "../format";
import { BoardBar } from "../home/BoardBar";
import { Chip } from "../ui/Chip";
import { ProjectIcon } from "../ui/ProjectIcon";
import styles from "./ProjectRow.module.css";

const SOURCE_LABEL: Record<SourceKind, string> = { linear: "Linear", github: "GitHub" };

type Props = {
  project: Project;
  /** Null until the project's items have loaded. */
  items: QueueItem[] | null;
  /** True when the items failed to load and none are held. */
  failed: boolean;
  /** This month's spend; null when the spend request failed or hasn't answered. */
  spendUsd: number | null;
  now: number;
};

/**
 * One project in the table. The whole row is a single link to its board, so everything inside is plain text:
 * the repo and ticket source are shown, not linked.
 */
export function ProjectRow({ project, items, failed, spendUsd, now }: Props) {
  const archived = project.archivedAt !== null;
  const chip = items && !archived ? projectChip(items) : null;
  const building = items ? items.filter((item) => boardColumn(item) === "progress").length : null;
  const latest = items && items.length > 0 ? items.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a)) : null;

  return (
    <Link to={`/projects/${encodeURIComponent(project.id)}`} className={`${styles.row} ${archived ? styles.dimmed : ""}`}>
      <span className={styles.project}>
        <ProjectIcon name={project.icon} tone={projectTone(items ?? [], project)} size={22} />
        <span className={styles.names}>
          <span className={styles.name}>{project.name}</span>
          {project.description && <span className={styles.description}>{project.description}</span>}
        </span>
      </span>
      <span className={styles.repo}>
        <span>{project.repo}</span>
        <span className={styles.source}>
          {SOURCE_LABEL[project.sourceKind]} · {project.sourceRef}
        </span>
      </span>
      <span className={styles.board}>
        {items ? (
          <BoardBar placed={placeItems(items, DEFAULT_DONE_WINDOW, now)} />
        ) : (
          <span className={styles.quiet}>{failed ? "Couldn't load the items" : "Loading"}</span>
        )}
      </span>
      <span className={styles.number}>
        <span className={styles.hidden}>Building: </span>
        <span data-cell="agents">{building ?? "—"}</span>
      </span>
      <span className={styles.activity}>
        <span className={styles.hidden}>Last activity: </span>
        {archived ? (
          <span className={styles.quiet}>Archived {formatArchived(project.archivedAt as number)}</span>
        ) : latest ? (
          <>
            <span className={styles.activityTitle}>{latest.title}</span>
            <span className={styles.when}> · {formatRelative(latest.updatedAt, now)}</span>
          </>
        ) : (
          <span className={styles.quiet}>{items ? "No activity yet" : "—"}</span>
        )}
      </span>
      <span className={styles.number}>
        <span className={styles.hidden}>Spent this month: </span>
        <span>{spendUsd === null ? "—" : formatUsd(spendUsd)}</span>
      </span>
      <span className={styles.chips}>
        {archived && <Chip tone="neutral">Archived</Chip>}
        {!archived && project.status === "paused" && <Chip tone="outline">Paused</Chip>}
        {chip && <Chip tone={chip.tone}>{chip.label}</Chip>}
      </span>
    </Link>
  );
}

const formatArchived = (at: number) => new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
