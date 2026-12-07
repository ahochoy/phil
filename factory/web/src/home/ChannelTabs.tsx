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

/**
 * A button per active project's chat channel, with a red ▲ on a project that has a Needs you item. They look
 * like tabs but are toggle buttons (the open channel is pressed): the chat below is one panel whose contents
 * change, not a set of tab panels.
 */
export function ChannelTabs({ projects, itemsByProject, selected, onSelect }: Props) {
  return (
    <div role="group" aria-label="Project chats" className={styles.tabs}>
      {projects.map((project) => {
        const active = project.id === selected;
        const needsYou = (itemsByProject[project.id] ?? []).some((item) => boardColumn(item) === "needs");
        return (
          <button
            key={project.id}
            type="button"
            aria-pressed={active}
            className={active ? `${styles.tab} ${styles.active}` : styles.tab}
            onClick={() => onSelect(project.id)}
          >
            # {project.name}
            {needsYou && <StatusShape column="needs" size={9} />}
          </button>
        );
      })}
    </div>
  );
}
