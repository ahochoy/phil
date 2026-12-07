import { useNavigate, useParams } from "react-router";
import { Board } from "../board/Board";
import { useProjectContext } from "./ProjectLayout";

/** The project's Board tab. Opening an item goes to its URL on the project. */
export function ProjectBoardPage() {
  const { project, items, reload, openChat } = useProjectContext();
  const navigate = useNavigate();
  const { itemId } = useParams();
  return (
    <Board
      items={items}
      project={project}
      selectedItemId={itemId}
      onOpenItem={(id) => navigate(`/projects/${encodeURIComponent(project.id)}/items/${encodeURIComponent(id)}`)}
      onChanged={reload}
      onReplyInChat={openChat}
    />
  );
}
