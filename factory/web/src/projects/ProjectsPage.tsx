import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api, type Project, type QueueItem } from "../api";
import { isActiveProject } from "../board/model";
import { usePolling } from "../usePolling";
import { DotWave } from "../ui/DotWave";
import { AddProjectModal } from "./AddProjectModal";
import styles from "./ProjectsPage.module.css";
import { ProjectRow } from "./ProjectRow";

const POLL_MS = 10_000;

const HEADINGS = ["PROJECT", "REPO · TICKETS", "BOARD", "AGENTS", "LAST ACTIVITY", "THIS MONTH", "STATUS"];

const message = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

const matches = (project: Project, query: string) =>
  `${project.name}\n${project.description}`.toLowerCase().includes(query.trim().toLowerCase());

/**
 * The projects list; at /projects/new (`adding`) the Add project modal is open over it. Closing the modal goes
 * back to /projects, and creating a project goes to its board.
 */
export function ProjectsPage({ adding = false }: { adding?: boolean }) {
  const navigate = useNavigate();
  return (
    <>
      <ProjectsList />
      <AddProjectModal
        opened={adding}
        // Replace /projects/new in the history, so Back doesn't open the modal again.
        onClose={() => navigate("/projects", { replace: true })}
        onCreated={(project) => navigate(`/projects/${encodeURIComponent(project.id)}`, { replace: true })}
      />
    </>
  );
}

/**
 * The projects table, with an Active and an Archived tab (`?archived=1`). Each shown project's items and the
 * month's spend are polled every 10 seconds. A project whose items fail to load keeps its row, and a failed
 * spend request only turns the spend column into a dash.
 */
function ProjectsList() {
  const [params] = useSearchParams();
  const archivedTab = params.get("archived") === "1";
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [items, setItems] = useState<Record<string, QueueItem[]>>({});
  const [failed, setFailed] = useState<Record<string, true>>({});
  const [spend, setSpend] = useState<Map<string, number> | null>(null);
  const [query, setQuery] = useState("");

  useEffect(() => {
    let live = true;
    api.listProjects().then(
      (list) => live && setProjects(list),
      (err) => live && setProjectsError(message(err, "could not load the projects")),
    );
    return () => {
      live = false;
    };
  }, []);

  const active = useMemo(() => (projects ?? []).filter(isActiveProject), [projects]);
  const archived = useMemo(() => (projects ?? []).filter((project) => !isActiveProject(project)), [projects]);
  const tabProjects = archivedTab ? archived : active;
  const tabKey = tabProjects.map((project) => project.id).join(",");

  const load = useCallback(async () => {
    const ids = tabKey === "" ? [] : tabKey.split(",");
    const spendRequest = api.getSpend().then(
      (response) => setSpend(new Map(response.month.byProject.filter((p) => p.projectId !== null).map((p) => [p.projectId as string, p.costUsd]))),
      // A failed poll keeps the figures already shown; the column stays a dash only if spend never loaded.
      () => {},
    );
    await Promise.all([
      spendRequest,
      ...ids.map(async (id) => {
        try {
          const list = await api.listItems(id);
          setItems((held) => ({ ...held, [id]: list }));
          setFailed((held) => {
            const rest = { ...held };
            delete rest[id];
            return rest;
          });
        } catch {
          setFailed((held) => ({ ...held, [id]: true }));
        }
      }),
    ]);
  }, [tabKey]);

  useEffect(() => {
    if (projects) void load();
  }, [projects, load]);
  usePolling(() => void load(), POLL_MS, projects !== null);

  if (projectsError) return <p className={styles.error}>{projectsError}</p>;
  if (!projects) {
    return (
      <p className={styles.loading}>
        <DotWave variant="loading" />
        Loading projects
      </p>
    );
  }

  const shown = tabProjects.filter((project) => matches(project, query));
  const label = archivedTab ? "Search the archive" : "Search active projects";
  const now = Date.now();

  let body;
  if (projects.length === 0) {
    body = <p className={styles.empty}>No projects yet.</p>;
  } else if (tabProjects.length === 0) {
    body = <p className={styles.empty}>{archivedTab ? "No archived projects." : "No active projects."}</p>;
  } else if (shown.length === 0) {
    body = <p className={styles.empty}>No projects match.</p>;
  } else {
    body = (
      <div className={styles.scroll}>
        <div className={styles.table}>
          <div className={styles.head} aria-hidden="true">
            {HEADINGS.map((heading) => (
              <span key={heading}>{heading}</span>
            ))}
          </div>
          <ul className={styles.list} aria-label={archivedTab ? "Archived projects" : "Active projects"}>
            {shown.map((project) => (
              <li key={project.id}>
                <ProjectRow
                  project={project}
                  items={items[project.id] ?? null}
                  failed={project.id in failed}
                  spendUsd={spend === null ? null : (spend.get(project.id) ?? 0)}
                  now={now}
                />
              </li>
            ))}
          </ul>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <div className={styles.top}>
        <div className={styles.titleBlock}>
          <h1 className={styles.title}>Projects</h1>
          <nav className={styles.tabs} aria-label="Project list">
            <Link to="/projects" className={styles.tab} aria-current={archivedTab ? undefined : "page"}>
              Active <span className={styles.count}>{active.length}</span>
            </Link>
            <Link to="/projects?archived=1" className={styles.tab} aria-current={archivedTab ? "page" : undefined}>
              Archived <span className={styles.count}>{archived.length}</span>
            </Link>
          </nav>
        </div>
        <div className={styles.tools}>
          <label className={styles.search}>
            <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-3.5-3.5" />
            </svg>
            <input type="text" aria-label={label} placeholder={label} value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <Link to="/projects/new" className={styles.add}>
            <span aria-hidden="true">+</span>Add project
          </Link>
        </div>
      </div>
      {body}
    </div>
  );
}
