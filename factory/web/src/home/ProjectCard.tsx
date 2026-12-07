import { Link } from "react-router";
import type { Project, QueueItem } from "../api";
import { mergedTime, placeItems, projectChip, projectTone } from "../board/model";
import { useBoardPrefs } from "../board/useBoardPrefs";
import type { LiveLine } from "../board/useLiveLines";
import { formatRelative } from "../format";
import { Chip } from "../ui/Chip";
import { DotWave } from "../ui/DotWave";
import { ProjectIcon } from "../ui/ProjectIcon";
import { StatusShape } from "../ui/StatusShape";
import { BoardBar } from "./BoardBar";
import styles from "./ProjectCard.module.css";

const NOW_LINES = 4;
const RECENT_LINES = 3;

type Props = {
  project: Project;
  /** Null until the first load answers. */
  items: QueueItem[] | null;
  /** The last load's error, if it failed. */
  error: string | null;
  lines: Record<string, LiveLine[]>;
  now: number;
};

/**
 * An active project on Home, linking to its board: icon, name and status chip, the board bar, what is
 * happening NOW (live lines of building items, then the items that need the user) and what merged RECENTLY.
 */
export function ProjectCard({ project, items, error, lines, now }: Props) {
  const { window: doneWindow } = useBoardPrefs(project.id);
  const placed = items ? placeItems(items, doneWindow, now) : null;
  const chip = items ? projectChip(items) : null;

  const happening = placed
    ? [
        ...placed.progress.map((item) => ({ item, column: "progress" as const, text: lines[item.id]?.at(-1)?.text ?? item.title })),
        ...placed.needs.map((item) => ({ item, column: "needs" as const, text: item.title })),
      ]
    : [];
  const shown = happening.slice(0, NOW_LINES);
  const recent = (items ?? [])
    .filter((item) => item.state === "merged")
    .sort((a, b) => mergedTime(b) - mergedTime(a))
    .slice(0, RECENT_LINES);

  return (
    <Link to={`/projects/${encodeURIComponent(project.id)}`} className={styles.card}>
      <div className={styles.top}>
        <h2 className={styles.name}>
          <ProjectIcon name={project.icon} tone={projectTone(items ?? [], project)} size={18} />
          {project.name}
        </h2>
        <span className={styles.chips}>
          {project.status === "paused" && <Chip tone="outline">Paused</Chip>}
          {chip && <Chip tone={chip.tone}>{chip.label}</Chip>}
        </span>
      </div>
      {placed ? (
        <>
          <BoardBar placed={placed} />
          <div className={styles.columns}>
            <div className={styles.column}>
              <span className={styles.label}>NOW</span>
              <ul className={styles.list} aria-label="Now">
                {shown.map(({ item, column, text }) => (
                  <li key={item.id} className={styles.now}>
                    <StatusShape column={column} size={9} live={column === "progress"} />
                    <span className={styles.lineText}>{text}</span>
                  </li>
                ))}
                {happening.length > shown.length && <li className={styles.quiet}>and {happening.length - shown.length} more</li>}
                {happening.length === 0 && <li className={styles.quiet}>Nothing running</li>}
              </ul>
            </div>
            <div className={styles.column}>
              <span className={styles.label}>RECENTLY</span>
              <ul className={styles.list} aria-label="Recently">
                {recent.map((item) => (
                  <li key={item.id} className={styles.recent}>
                    <span className={styles.when}>{formatRelative(mergedTime(item), now)}</span>
                    <span className={styles.lineText}>{item.title}</span>
                  </li>
                ))}
                {recent.length === 0 && <li className={styles.quiet}>Nothing merged yet</li>}
              </ul>
            </div>
          </div>
        </>
      ) : (
        !error && (
          <span className={styles.loading}>
            <DotWave variant="loading" />
            Loading the board
          </span>
        )
      )}
      {error && <p className={styles.error}>{items ? `Couldn't refresh the items: ${error}` : `Couldn't load the items: ${error}`}</p>}
    </Link>
  );
}
