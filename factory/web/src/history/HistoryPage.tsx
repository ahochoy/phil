import { NativeSelect } from "@mantine/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { api, type Project, type QueueItem } from "../api";
import { boardColumn, isActiveProject, mergedTime } from "../board/model";
import { prNumber } from "../board/cards/ReviewCard";
import { formatDate } from "../format";
import { useProjectContext } from "../pages/ProjectLayout";
import { DotWave } from "../ui/DotWave";
import { ProjectIcon } from "../ui/ProjectIcon";
import { StatusShape } from "../ui/StatusShape";
import { usePolling } from "../usePolling";
import styles from "./HistoryPage.module.css";

const POLL_MS = 10_000;

type Ended = "merged" | "stopped" | "dropped" | "failed";
const OUTCOMES: { value: Ended; label: string }[] = [
  { value: "merged", label: "Merged" },
  { value: "stopped", label: "Stopped" },
  { value: "dropped", label: "Dropped" },
  { value: "failed", label: "Failed" },
];
const isEnded = (item: QueueItem): boolean => OUTCOMES.some((outcome) => outcome.value === item.state);

/** When an item ended: the merge for merged items, otherwise its last update. */
const endedAt = (item: QueueItem) => (item.state === "merged" ? mergedTime(item) : item.updatedAt);

/**
 * The item's shape: Done's square for a merge, a hollow one for stopped and dropped items (they have no board
 * column), and Needs you's triangle, named Failed, for a failure.
 */
function EndedMark({ item }: { item: QueueItem }) {
  if (item.state === "stopped" || item.state === "dropped") {
    const label = item.state === "stopped" ? "Stopped" : "Dropped";
    return (
      <svg role="img" aria-label={label} width={12} height={12} viewBox="0 0 14 14" className={styles.mark}>
        <rect x="2.5" y="2.5" width="9" height="9" style={{ fill: "none", stroke: "var(--done)", strokeWidth: 1.5 }} />
      </svg>
    );
  }
  if (item.state === "failed") return <StatusShape column="needs" size={12} label="Failed" />;
  return <StatusShape column={boardColumn(item) ?? "done"} size={12} />;
}

function outcomeText(item: QueueItem): string {
  switch (item.state) {
    case "merged": {
      const number = prNumber(item.run?.prUrl);
      return number === null ? "Merged" : `Merged · PR #${number}`;
    }
    case "stopped":
      return item.run?.outcome || "Stopped";
    case "dropped":
      return "Dropped";
    default: {
      const reason = item.run?.outcome;
      if (!reason) return "Failed";
      return reason.startsWith("Failed") ? reason : `Failed · ${reason}`;
    }
  }
}

type ViewProps = {
  /** The projects whose items these are; an archived one is still listed. */
  projects: Project[];
  items: QueueItem[];
  /** Set on a project's History tab: its rows leave out the project and there is no project filter. */
  fixedProjectId?: string;
  /** Projects whose items couldn't be loaded; the rest still show. */
  unavailable?: Project[];
};

/** The filters and the list. Filters live in the address (`?project=`, `?outcome=`), so a link can open them applied. */
function HistoryView({ projects, items, fixedProjectId, unavailable = [] }: ViewProps) {
  const [params, setParams] = useSearchParams();
  const names = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);

  const outcomeParam = params.get("outcome") ?? "";
  const outcome = OUTCOMES.some((o) => o.value === outcomeParam) ? outcomeParam : "";
  const projectParam = params.get("project") ?? "";
  const projectId = fixedProjectId === undefined && names.has(projectParam) ? projectParam : "";

  const setFilter = (key: "project" | "outcome", value: string) => {
    const next = new URLSearchParams(params);
    if (value === "") next.delete(key);
    else next.set(key, value);
    setParams(next, { replace: true });
  };

  const ended = useMemo(() => items.filter(isEnded).sort((a, b) => endedAt(b) - endedAt(a)), [items]);
  const shown = ended.filter((item) => (outcome === "" || item.state === outcome) && (projectId === "" || item.projectId === projectId));

  const projectOptions = [
    { value: "", label: "All projects" },
    ...projects.filter(isActiveProject).map((project) => ({ value: project.id, label: project.name })),
    ...projects.filter((project) => !isActiveProject(project)).map((project) => ({ value: project.id, label: `${project.name} (archived)` })),
  ];

  return (
    <div className={styles.page}>
      {unavailable.length > 0 && (
        <p role="status" className={styles.note}>
          {`Couldn't load the items of ${unavailable.map((project) => project.name).join(", ")}.`}
        </p>
      )}
      {ended.length === 0 ? (
        <p className={styles.empty}>Nothing has finished yet.</p>
      ) : (
        <>
          <div className={styles.filters}>
            {fixedProjectId === undefined && (
              <NativeSelect
                label="Project"
                data={projectOptions}
                value={projectId}
                onChange={(e) => setFilter("project", e.currentTarget.value)}
                classNames={{ root: styles.filter, label: styles.filterLabel, input: styles.filterInput }}
              />
            )}
            <NativeSelect
              label="Outcome"
              data={[{ value: "", label: "All" }, ...OUTCOMES]}
              value={outcome}
              onChange={(e) => setFilter("outcome", e.currentTarget.value)}
              classNames={{ root: styles.filter, label: styles.filterLabel, input: styles.filterInput }}
            />
          </div>
          {shown.length === 0 ? (
            <p className={styles.empty}>No items match.</p>
          ) : (
            <ul aria-label="Ended items" className={styles.list}>
              {shown.map((item) => {
                const owner = names.get(item.projectId);
                return (
                  <li key={item.id} className={fixedProjectId === undefined ? `${styles.row} ${styles.withProject}` : styles.row}>
                    <EndedMark item={item} />
                    <span className={styles.key}>{item.externalKey}</span>
                    <Link className={styles.title} to={`/projects/${encodeURIComponent(fixedProjectId ?? item.projectId)}/items/${encodeURIComponent(item.id)}`}>
                      {item.title}
                    </Link>
                    {fixedProjectId === undefined && (
                      <span className={styles.project}>
                        {owner && <ProjectIcon name={owner.icon} tone={isActiveProject(owner) ? "default" : "archived"} size={14} />}
                        <span className={styles.projectName}>{owner?.name ?? ""}</span>
                      </span>
                    )}
                    <span className={styles.outcome}>{outcomeText(item)}</span>
                    <span className={styles.when}>{formatDate(endedAt(item))}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

/** A project's History tab: the items its layout already holds. */
function ProjectHistory({ projectId }: { projectId: string }) {
  const { project, items } = useProjectContext();
  const projects = useMemo(() => [project], [project]);
  return <HistoryView projects={projects} items={items} fixedProjectId={projectId} />;
}

/**
 * The factory-wide History at /history, outside any project layout: it loads the projects (archived ones
 * too, since history is a record) and each one's items, and refreshes both every 10 seconds. A project whose
 * items fail to load gets a note; the others still show.
 */
function FactoryHistory() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [items, setItems] = useState<Record<string, QueueItem[]>>({});
  const [failed, setFailed] = useState<Record<string, true>>({});
  // Loading shows only until the first round has finished; later, a project whose items haven't arrived yet adds nothing.
  const [firstRoundDone, setFirstRoundDone] = useState(false);
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // A round (projects, then each project's items) that is still running makes the next tick skip, so a slow
  // round can't apply its older answers after a newer one's.
  const running = useRef(false);

  const load = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      let list: Project[];
      try {
        list = await api.listProjects();
      } catch (err) {
        if (live.current) setProjectsError(err instanceof Error ? err.message : "could not load the projects");
        return;
      }
      if (!live.current) return;
      setProjectsError(null);
      setProjects(list);
      await Promise.all(
        list.map(async (project) => {
          try {
            const loaded = await api.listItems(project.id);
            if (!live.current) return;
            setItems((held) => ({ ...held, [project.id]: loaded }));
            setFailed((held) => {
              const rest = { ...held };
              delete rest[project.id];
              return rest;
            });
          } catch {
            if (live.current) setFailed((held) => ({ ...held, [project.id]: true }));
          }
        }),
      );
      if (live.current) setFirstRoundDone(true);
    } finally {
      running.current = false;
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  usePolling(() => void load(), POLL_MS, true);

  const all = useMemo(() => Object.values(items).flat(), [items]);

  return (
    <div className={styles.screen}>
      <div className={styles.intro}>
        <h1 className={styles.heading}>History</h1>
        <p className={styles.lead}>Everything Phil has merged, stopped, dropped or failed, newest first.</p>
      </div>
      {projectsError && projects === null ? (
        <p role="alert" className={styles.note}>
          {projectsError}
        </p>
      ) : projects === null || !firstRoundDone ? (
        <p className={styles.loading}>
          <DotWave variant="loading" />
          Loading history
        </p>
      ) : (
        <HistoryView projects={projects} items={all} unavailable={projects.filter((project) => project.id in failed)} />
      )}
    </div>
  );
}

/**
 * Ended items, newest first: merged (also those older than the board's Done window), stopped, dropped and
 * failed. With a `projectId` it is that project's History tab; without one it is the whole factory's.
 */
export function HistoryPage({ projectId }: { projectId?: string }) {
  return projectId === undefined ? <FactoryHistory /> : <ProjectHistory projectId={projectId} />;
}
