import { useCallback, useEffect, useRef, useState } from "react";
import { Link, NavLink, Outlet, useMatch, useOutletContext, useParams } from "react-router";
import { api, type Project, type QueueItem } from "../api";
import { boardColumn, projectTone } from "../board/model";
import { chatReserve, FloatingChat } from "../components/FloatingChat";
import { useChatSize } from "../components/useChatSize";
import { OWNER_NAME, safeHref } from "../format";
import { useHeaderCrumbs } from "../shell/headerCrumbs";
import { usePolling } from "../usePolling";
import { Chip } from "../ui/Chip";
import { DotWave } from "../ui/DotWave";
import { VisuallyHidden } from "../ui/VisuallyHidden";
import styles from "./ProjectLayout.module.css";

const POLL_MS = 10_000;

/**
 * What a project's screens share: the project, its items (polled every 10 seconds) and a way to reload them.
 * A screen that saves the project hands the server's copy to `replaceProject`, so the frame (breadcrumbs,
 * Paused and Archived chips, repo links) shows it at once.
 */
export type ProjectContext = {
  project: Project;
  items: QueueItem[];
  reload(): void;
  openChat(): void;
  replaceProject(project: Project): void;
  /** While the floating chat is open, the room it covers at the right of the window (a CSS length). */
  chatReserve: string | null;
};

export function useProjectContext(): ProjectContext {
  return useOutletContext<ProjectContext>();
}

/** The repository on GitHub, when the project's repo reads as owner/name. */
function repoLink(project: Project): { label: string; href: string } | null {
  if (!OWNER_NAME.test(project.repo)) return null;
  const href = safeHref(`https://github.com/${project.repo}`);
  return href ? { label: `github / ${project.repo}`, href } : null;
}

/**
 * Where the tickets come from. GitHub issues link to the repo's issue list. A Linear project only holds the
 * team's id, so the team is read off an item's ticket URL (linear.app/<workspace>/issue/<KEY>-<n>) when there is one.
 */
function sourceLink(project: Project, items: QueueItem[]): { label: string; href: string } | null {
  if (project.sourceKind === "github") {
    if (!OWNER_NAME.test(project.sourceRef)) return null;
    const href = safeHref(`https://github.com/${project.sourceRef}/issues`);
    return href ? { label: `issues / ${project.sourceRef}`, href } : null;
  }
  for (const item of items) {
    const match = /^https:\/\/linear\.app\/([\w-]+)\/issue\/([A-Z0-9]+)-\d+/.exec(item.externalUrl);
    if (match) return { label: `linear / ${match[2]}`, href: `https://linear.app/${match[1]}/team/${match[2]}` };
  }
  return null;
}

const VIEWS = [
  { label: "Board", path: "", end: true },
  { label: "History", path: "/history", end: false },
  { label: "Docs and links", path: "/links", end: false },
  { label: "Settings", path: "/settings", end: false },
];

/**
 * A project's frame: breadcrumbs in the header, the sub-nav, links to the repo and the ticket source, and the
 * floating chat button that opens the project chat as a panel. The page itself renders in the outlet.
 * An open item has the chat as one of its panes, so there the floating chat is left out, and the layout
 * fills the window so each pane can scroll on its own.
 */
export function ProjectLayout() {
  const { id = "" } = useParams();
  const itemView = useMatch("/projects/:id/items/:itemId") !== null;
  const settingsView = useMatch("/projects/:id/settings/*") !== null;
  const linksView = useMatch("/projects/:id/links/*") !== null;
  // A project's History renders HistoryView without the global page's "History" h1, so it keeps this one.
  const ownHeading = settingsView || linksView;
  const [project, setProject] = useState<Project | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [items, setItems] = useState<QueueItem[] | null>(null);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [chatOpen, setChatOpen] = useState(false);
  const chatSize = useChatSize();
  // The item view shows the chat as a pane, so the floating one closes rather than reopen on the way back.
  useEffect(() => {
    if (itemView) setChatOpen(false);
  }, [itemView]);

  useEffect(() => {
    let live = true;
    setProject(null);
    setMissing(false);
    setProjectError(null);
    setItems(null);
    api.listProjects().then(
      (list) => {
        if (!live) return;
        const found = list.find((p) => p.id === id);
        if (found) setProject(found);
        else setMissing(true);
      },
      (err) => live && setProjectError(err instanceof Error ? err.message : "could not load the project"),
    );
    return () => {
      live = false;
    };
  }, [id]);

  // Only the newest load's answer counts, and only while its project is still the one shown: a slow answer
  // for the project left behind, or one overtaken by a reload, is dropped.
  const shownId = useRef(id);
  shownId.current = id;
  const latestLoad = useRef(0);
  const loading = useRef(false);
  const loadItems = useCallback(async () => {
    const load = ++latestLoad.current;
    const current = () => load === latestLoad.current && shownId.current === id;
    loading.current = true;
    try {
      const loaded = await api.listItems(id);
      if (!current()) return;
      setItems(loaded);
      setItemsError(null);
    } catch (err) {
      if (!current()) return;
      setItemsError(err instanceof Error ? err.message : "could not load the items");
    } finally {
      if (load === latestLoad.current) loading.current = false;
    }
  }, [id]);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);
  // A poll waits its turn: none starts while a load is still out.
  usePolling(
    () => {
      if (!loading.current) void loadItems();
    },
    POLL_MS,
    !missing,
  );

  useHeaderCrumbs(
    project
      ? [
          { label: "Projects", to: "/projects" },
          { label: project.name, icon: project.icon, iconTone: projectTone(items ?? [], project) },
        ]
      : undefined,
  );

  if (missing) {
    return (
      <div className={styles.message}>
        <p>That project doesn't exist.</p>
        <Link to="/projects">All projects</Link>
      </div>
    );
  }
  if (projectError) return <p className={styles.error}>{projectError}</p>;
  if (!project) return <Loading text="Loading the project" />;

  const repo = repoLink(project);
  const source = sourceLink(project, items ?? []);
  const context: ProjectContext | null = items
    ? {
        project,
        items,
        reload: () => void loadItems(),
        openChat: () => setChatOpen(true),
        replaceProject: setProject,
        chatReserve: chatOpen && !itemView ? chatReserve(chatSize.size) : null,
      }
    : null;

  const layoutClass = itemView ? `${styles.layout} ${styles.fill}` : `${styles.layout} ${styles.roomForChat}`;

  return (
    // data-fill-window tells the app shell to stop at the window's height (AppShell.module.css).
    <div className={layoutClass} data-fill-window={itemView ? "" : undefined}>
      <div className={styles.page}>
        {/* The name shows in the breadcrumbs; settings and links pages have their own visible heading. */}
        {!ownHeading && <VisuallyHidden as="h1">{project.name}</VisuallyHidden>}
        <div className={styles.bar}>
          <nav aria-label="Project views" className={styles.views}>
            {VIEWS.map((view) => (
              <NavLink
                key={view.label}
                to={`/projects/${encodeURIComponent(project.id)}${view.path}`}
                end={view.end}
                className={({ isActive }) => (isActive ? `${styles.view} ${styles.active}` : styles.view)}
              >
                {view.label}
              </NavLink>
            ))}
          </nav>
          <div className={styles.links}>
            {project.archivedAt !== null ? <Chip tone="neutral">Archived</Chip> : project.status === "paused" && <Chip tone="outline">Paused</Chip>}
            {repo && (
              <a className={styles.link} href={repo.href} target="_blank" rel="noopener noreferrer">
                {repo.label}
              </a>
            )}
            {source && (
              <a className={styles.link} href={source.href} target="_blank" rel="noopener noreferrer">
                {source.label}
              </a>
            )}
          </div>
        </div>
        {itemsError && <p className={styles.error}>{items ? `Couldn't refresh the items: ${itemsError}` : itemsError}</p>}
        {context ? <Outlet context={context} /> : !itemsError && <Loading text="Loading the board" />}
      </div>
      {!itemView && (
        <FloatingChat
          project={project}
          waiting={(items ?? []).filter((item) => boardColumn(item) === "needs").length}
          open={chatOpen}
          onOpenChange={setChatOpen}
          chatSize={chatSize}
        />
      )}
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
