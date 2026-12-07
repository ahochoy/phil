import { useRef, type KeyboardEvent } from "react";
import type { Project, QueueItem } from "../api";
import { boardColumn } from "../board/model";
import { StatusShape } from "../ui/StatusShape";
import styles from "./ChannelTabs.module.css";

type Props = {
  projects: Project[];
  itemsByProject: Record<string, QueueItem[]>;
  selected: string | null;
  onSelect(projectId: string): void;
};

/** A tab per active project's chat channel, with a red ▲ on a project that has a Needs you item. */
export function ChannelTabs({ projects, itemsByProject, selected, onSelect }: Props) {
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  // Arrow keys move between tabs and open the one they land on, as tabs do.
  function onKeyDown(event: KeyboardEvent, index: number) {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = (index + step + projects.length) % projects.length;
    tabs.current[next]?.focus();
    onSelect(projects[next].id);
  }

  return (
    <div role="tablist" aria-label="Project chats" className={styles.tabs}>
      {projects.map((project, index) => {
        const active = project.id === selected;
        const needsYou = (itemsByProject[project.id] ?? []).some((item) => boardColumn(item) === "needs");
        return (
          <button
            key={project.id}
            ref={(el) => {
              tabs.current[index] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active || (selected === null && index === 0) ? 0 : -1}
            className={active ? `${styles.tab} ${styles.active}` : styles.tab}
            onClick={() => onSelect(project.id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            # {project.name}
            {needsYou && <StatusShape column="needs" size={9} />}
          </button>
        );
      })}
    </div>
  );
}
