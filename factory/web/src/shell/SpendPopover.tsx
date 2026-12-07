import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type LimitStatus, type Project, type SpendResponse } from "../api";
import { formatUsd } from "../format";
import { ProjectIcon } from "../ui/ProjectIcon";
import styles from "./SpendPopover.module.css";

const percentOf = (spent: number, limit: number) => Math.min(100, (spent / limit) * 100);
/** Step names are stored as `review_strong`; read them as words. */
const stepLabel = (step: string) => step.replaceAll("_", " ");

function WeekRow({ week }: { week: LimitStatus }) {
  const hasLimit = week.limitUsd > 0;
  return (
    <div className={styles.weekRow}>
      <span className={styles.label}>This week</span>
      <span className={styles.weekFigure}>{hasLimit ? `${formatUsd(week.spentUsd)} of ${formatUsd(week.limitUsd)}` : `${formatUsd(week.spentUsd)} · no weekly limit`}</span>
    </div>
  );
}

/**
 * The Spend tab's content, with no tab strip: the month against its limit, the week, spend by project and
 * the step and model breakdown. Daily bars, projections and token or compute tiles are left out: the
 * spend API has no data for them.
 */
export function SpendPopover({ spend, failed, thresholds, onNavigate }: { spend: SpendResponse | null; failed: boolean; thresholds: number[]; onNavigate: () => void }) {
  const [projects, setProjects] = useState<Project[]>([]);
  useEffect(() => {
    let live = true;
    api
      .listProjects()
      .then((list) => live && setProjects(list))
      .catch(() => undefined); // Rows then show the name the ledger recorded, and no icon.
    return () => {
      live = false;
    };
  }, []);

  if (!spend) {
    return <p className={styles.message}>{failed ? "Couldn't read the spend just now. It will try again shortly." : "Loading spend…"}</p>;
  }

  const month = spend.status.month;
  const hasLimit = month.limitUsd > 0;
  const marker = hasLimit && thresholds.length > 0 ? thresholds[0] : null;
  const byId = new Map(projects.map((p) => [p.id, p]));
  const rows = [...spend.month.byProject].sort((a, b) => b.costUsd - a.costUsd);
  const biggest = Math.max(0, ...rows.map((r) => r.costUsd));
  const steps = [...spend.month.byStepModel].sort((a, b) => b.costUsd - a.costUsd);

  return (
    <div className={styles.body}>
      <section className={styles.block} aria-label="This month">
        <span className={styles.label}>This month</span>
        <div className={styles.total}>
          <span className={styles.amount}>{formatUsd(month.spentUsd)}</span>
          <span className={styles.of}>{hasLimit ? `of ${formatUsd(month.limitUsd)} limit` : "No monthly limit"}</span>
        </div>
        {hasLimit && (
          <>
            <div className={styles.track} role="img" aria-label={`${formatUsd(month.spentUsd)} of ${formatUsd(month.limitUsd)} spent this month`}>
              <span
                data-testid="month-fill"
                className={month.reached ? `${styles.fill} ${styles.fillReached}` : styles.fill}
                style={{ width: `${Math.round(percentOf(month.spentUsd, month.limitUsd) * 10) / 10}%` }}
              />
              {marker !== null && <span data-testid="threshold-marker" aria-hidden="true" className={styles.marker} style={{ left: `${marker}%` }} />}
            </div>
            {marker !== null && (
              <span className={styles.legend}>
                <span aria-hidden="true" className={styles.legendMark} />
                {`Alert at ${marker}%`}
              </span>
            )}
          </>
        )}
      </section>

      <WeekRow week={spend.status.week} />

      <section className={styles.block} aria-label="Spend by project">
        <span className={styles.label}>By project</span>
        {rows.length === 0 && <p className={styles.empty}>Nothing spent this month yet.</p>}
        {rows.map((row) => {
          const known = row.projectId ? byId.get(row.projectId) : undefined;
          return (
            <div key={row.projectId ?? "other"} className={styles.projectRow}>
              <span className={styles.projectName}>
                {known ? <ProjectIcon name={known.icon} tone="default" size={12} /> : <span className={styles.noIcon} />}
                <span className={styles.ellipsis}>{known?.name ?? row.name ?? "Other"}</span>
              </span>
              <span aria-hidden="true" className={styles.projectTrack}>
                <span className={styles.projectFill} style={{ width: `${biggest > 0 ? (row.costUsd / biggest) * 100 : 0}%` }} />
              </span>
              <span className={styles.cost}>{formatUsd(row.costUsd)}</span>
            </div>
          );
        })}
      </section>

      {steps.length > 0 && (
        <section className={styles.block} aria-label="Spend by step and model">
          <span className={styles.label}>By step and model</span>
          <ul className={styles.steps}>
            {steps.map((row) => (
              <li key={`${row.step}/${row.model}`} className={styles.stepRow}>
                <span className={styles.ellipsis}>{stepLabel(row.step)}</span>
                <span className={styles.model}>{row.model}</span>
                <span className={styles.cost}>{formatUsd(row.costUsd)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className={styles.footer}>
        <Link to="/settings/budget" onClick={onNavigate}>
          Budget settings
        </Link>
      </div>
    </div>
  );
}
