import { useNavigate } from "react-router";
import { Board } from "../board/Board";
import { useProjectContext } from "./ProjectLayout";

/**
 * The project's Board tab. Opening an item goes to its URL on the project, which shows the item view
 * (ItemView): stacked lanes, the chat and the item's agent sidebar.
 */
export function ProjectBoardPage() {
  const { project, items, reload, openChat, chatReserve } = useProjectContext();
  const navigate = useNavigate();
  const projectPath = `/projects/${encodeURIComponent(project.id)}`;
  return (
    <Board
      items={items}
      project={project}
      onOpenItem={(id) => navigate(`${projectPath}/items/${encodeURIComponent(id)}`)}
      onChanged={reload}
      onReplyInChat={openChat}
      reserveRight={chatReserve}
    />
  );
}
