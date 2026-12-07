import { useNavigate, useParams } from "react-router";
import { Board } from "../board/Board";
import { AgentSidebar } from "../item/AgentSidebar";
import { useProjectContext } from "./ProjectLayout";
import styles from "./ProjectBoardPage.module.css";

/**
 * The project's Board tab. Opening an item goes to its URL on the project, which shows the item's agent
 * sidebar beside the board; closing the sidebar goes back to the board.
 */
export function ProjectBoardPage() {
  const { project, items, reload, openChat } = useProjectContext();
  const navigate = useNavigate();
  const { itemId } = useParams();
  const projectPath = `/projects/${encodeURIComponent(project.id)}`;
  const board = (
    <Board
      items={items}
      project={project}
      selectedItemId={itemId}
      onOpenItem={(id) => navigate(`${projectPath}/items/${encodeURIComponent(id)}`)}
      onChanged={reload}
      onReplyInChat={openChat}
    />
  );
  if (!itemId) return board;
  return (
    <div className={styles.withSidebar}>
      <div className={styles.board}>{board}</div>
      <AgentSidebar key={itemId} itemId={itemId} repo={project.repo} onChanged={reload} onClose={() => navigate(projectPath)} />
    </div>
  );
}
