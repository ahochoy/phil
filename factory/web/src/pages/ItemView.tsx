import { useNavigate, useParams } from "react-router";
import { StackedLanes } from "../board/StackedLanes";
import { useBoardPrefs } from "../board/useBoardPrefs";
import { ChatPanel } from "../components/ChatPanel";
import { AgentSidebar } from "../item/AgentSidebar";
import styles from "./ItemView.module.css";
import { useProjectContext } from "./ProjectLayout";

/**
 * An item opened from the board: the board as stacked lanes on the left, the project chat in the middle and
 * the item's agent sidebar on the right, pushing the chat over. Each pane scrolls on its own. On narrow
 * screens the sidebar takes the full width. Closing the sidebar goes back to the board.
 */
export function ItemView() {
  const { project, items, reload } = useProjectContext();
  const { itemId = "" } = useParams();
  const navigate = useNavigate();
  const { window: doneWindow } = useBoardPrefs(project.id);
  const projectPath = `/projects/${encodeURIComponent(project.id)}`;

  return (
    <div className={styles.view}>
      <div className={styles.lanes}>
        <StackedLanes
          items={items}
          projectId={project.id}
          doneWindow={doneWindow}
          selectedItemId={itemId}
          onOpenItem={(id) => navigate(`${projectPath}/items/${encodeURIComponent(id)}`)}
        />
      </div>
      <aside aria-label="Project chat" className={styles.chat}>
        <h2 className={styles.chatTitle}># {project.name}</h2>
        <ChatPanel projectId={project.id} />
      </aside>
      <div className={styles.sidebar}>
        <AgentSidebar key={itemId} itemId={itemId} repo={project.repo} onChanged={reload} onClose={() => navigate(projectPath)} />
      </div>
    </div>
  );
}
