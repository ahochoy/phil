import { Link } from "react-router";
import type { QueueItem } from "../api";
import { boardColumn, mergedTime } from "../board/model";
import { prNumber } from "../board/cards/ReviewCard";
import { useProjectContext } from "../pages/ProjectLayout";
import { StatusShape } from "../ui/StatusShape";
import styles from "./HistoryPage.module.css";

const ENDED: QueueItem["state"][] = ["merged", "stopped", "dropped", "failed"];

/** When an item ended: the merge for merged items, otherwise its last update. */
const endedAt = (item: QueueItem) => (item.state === "merged" ? mergedTime(item) : item.updatedAt);

/** Stopped and dropped items have no board column; they get a hollow version of Done's square. */
function EndedMark({ item }: { item: QueueItem }) {
  if (item.state === "stopped" || item.state === "dropped") {
    const label = item.state === "stopped" ? "Stopped" : "Dropped";
    return (
      <svg role="img" aria-label={label} width={12} height={12} viewBox="0 0 14 14" className={styles.mark}>
        <rect x="2.5" y="2.5" width="9" height="9" style={{ fill: "none", stroke: "var(--done)", strokeWidth: 1.5 }} />
      </svg>
    );
  }
  return <StatusShape column={boardColumn(item) ?? "done"} size={12} />;
}

function outcome(item: QueueItem): string {
  switch (item.state) {
    case "merged": {
      const number = prNumber(item.run?.prUrl);
      return number === null ? "Merged" : `Merged · PR #${number}`;
    }
    case "stopped":
      return item.run?.outcome || "Stopped";
    case "dropped":
      return "Dropped";
    default:
      return item.run?.outcome || "Failed";
  }
}

/**
 * Ended items, newest first: merged (also those older than the board's Done window), stopped, dropped and
 * failed. For now it is a project's History tab, fed by the project layout's items.
 */
export function HistoryPage({ projectId }: { projectId?: string }) {
  const { items } = useProjectContext();
  const ended = items.filter((item) => ENDED.includes(item.state)).sort((a, b) => endedAt(b) - endedAt(a));

  if (ended.length === 0) return <p className={styles.empty}>Nothing has ended yet.</p>;
  return (
    <ul aria-label="Ended items" className={styles.list}>
      {ended.map((item) => (
        <li key={item.id} className={styles.row}>
          <EndedMark item={item} />
          <span className={styles.key}>{item.externalKey}</span>
          <Link className={styles.title} to={`/projects/${encodeURIComponent(projectId ?? item.projectId)}/items/${encodeURIComponent(item.id)}`}>
            {item.title}
          </Link>
          <span className={styles.outcome}>{outcome(item)}</span>
          <span className={styles.when}>{new Date(endedAt(item)).toLocaleDateString()}</span>
        </li>
      ))}
    </ul>
  );
}
