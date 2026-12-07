import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { api, type Project, type QueueItem } from "../api";
import { boardColumn, isActiveProject } from "../board/model";
import { useLiveLines } from "../board/useLiveLines";
import { ChatPanel } from "../components/ChatPanel";
import { usePolling } from "../usePolling";
import { DotWave } from "../ui/DotWave";
import { ChannelTabs } from "./ChannelTabs";
import styles from "./Home.module.css";
import { ProjectCard } from "./ProjectCard";

const POLL_MS = 10_000;

/**
 * The chat Home opens on: the first active project with a Needs you item, else the active project with the
 * most recently updated item, else the first active project, else none.
 */
export function defaultChannel(projects: Project[], itemsByProject: Record<string, QueueItem[]>): string | null {
  const active = projects.filter(isActiveProject);
  const needing = active.find((project) => (itemsByProject[project.id] ?? []).some((item) => boardColumn(item) === "needs"));
  if (needing) return needing.id;
  let latest: { id: string; at: number } | null = null;
  for (const project of active) {
    for (const item of itemsByProject[project.id] ?? []) {
      if (!latest || item.updatedAt > latest.at) latest = { id: project.id, at: item.updatedAt };
    }
  }
  return latest?.id ?? active[0]?.id ?? null;
}

const message = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/**
 * Home: the chat with Phil on the left, with a tab per active project's channel, and the active projects'
 * cards on the right. Each project's items are polled every 10 seconds; one project failing to load shows
 * on its own card and leaves the others alone.
 */
export function Home() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [items, setItems] = useState<Record<string, QueueItem[]>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [chosen, setChosen] = useState<string | null>(null);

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
  const activeKey = active.map((project) => project.id).join(",");

  const loadItems = useCallback(async () => {
    const ids = activeKey === "" ? [] : activeKey.split(",");
    await Promise.all(
      ids.map(async (id) => {
        try {
          const list = await api.listItems(id);
          setItems((held) => ({ ...held, [id]: list }));
          setErrors((held) => {
            const rest = { ...held };
            delete rest[id];
            return rest;
          });
        } catch (err) {
          setErrors((held) => ({ ...held, [id]: message(err, "could not load the items") }));
        }
      }),
    );
  }, [activeKey]);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);
  usePolling(() => void loadItems(), POLL_MS, activeKey !== "");

  // The default channel is picked once every project has answered, so later polls never move the chat.
  const settled = active.every((project) => project.id in items || project.id in errors);
  const channel = chosen !== null && active.some((project) => project.id === chosen) ? chosen : null;
  useEffect(() => {
    if (channel === null && settled && active.length > 0) setChosen(defaultChannel(active, items));
  }, [channel, settled, active, items]);

  const building = active.flatMap((project) => (items[project.id] ?? []).filter((item) => boardColumn(item) === "progress").map((item) => item.id));
  const lines = useLiveLines(building);
  const now = Date.now();

  if (projectsError) return <p className={styles.error}>{projectsError}</p>;
  if (!projects) return <Loading text="Loading your projects" />;
  if (active.length === 0) {
    return (
      <div className={styles.empty}>
        <p>No active projects yet.</p>
        <Link to="/projects/new" className={styles.add}>
          <span aria-hidden="true">+</span>Add project
        </Link>
      </div>
    );
  }

  return (
    <div className={styles.home}>
      <section aria-label="Chat with Phil" className={styles.chat}>
        {channel ? (
          <ChatPanel
            projectId={channel}
            title={<ChannelTabs projects={active} itemsByProject={items} selected={channel} onSelect={setChosen} />}
          />
        ) : (
          <Loading text="Loading the chat" />
        )}
      </section>
      <section aria-labelledby="active-projects" className={styles.projects}>
        <div className={styles.projectsHead}>
          <h1 id="active-projects" className={styles.heading}>
            Active projects
          </h1>
          <span className={styles.headLinks}>
            <Link to="/projects" className={styles.all}>
              All projects
            </Link>
            <Link to="/projects/new" className={styles.add}>
              <span aria-hidden="true">+</span>Add project
            </Link>
          </span>
        </div>
        {active.map((project) => (
          <ProjectCard
            key={project.id}
            project={project}
            items={items[project.id] ?? null}
            error={errors[project.id] ?? null}
            lines={lines}
            now={now}
          />
        ))}
      </section>
    </div>
  );
}

function Loading({ text }: { text: string }) {
  return (
    <p className={styles.loading}>
      <DotWave variant="loading" />
      {text}
    </p>
  );
}
