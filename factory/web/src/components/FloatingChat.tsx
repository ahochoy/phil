import { useEffect, useRef, useState } from "react";
import type { Project } from "../api";
import avatar from "../assets/phil-avatar.png";
import { Button } from "../ui/Button";
import { StatusShape } from "../ui/StatusShape";
import { ChatPanel } from "./ChatPanel";
import styles from "./FloatingChat.module.css";

type Props = {
  project: Project;
  /** How many of the project's items need the user. */
  waiting: number;
  /** Pass both to open the panel from elsewhere (the board's Reply in chat); otherwise it keeps its own state. */
  open?: boolean;
  onOpenChange?(open: boolean): void;
};

/**
 * The project chat behind a floating button at the bottom right: Phil's bobbing avatar, `# <project>` and
 * the questions waiting, with a red ▲ when there are any. It opens the chat as a panel on the right.
 */
export function FloatingChat({ project, waiting, open: controlled, onOpenChange }: Props) {
  const [own, setOwn] = useState(false);
  const open = controlled ?? own;
  const setOpen = (next: boolean) => {
    setOwn(next);
    onOpenChange?.(next);
  };
  const channel = `# ${project.name}`;
  const panelRef = useRef<HTMLElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(open);

  // Focus follows the swap: into the panel when it opens, back to the button when it closes.
  useEffect(() => {
    if (open && !wasOpen.current) panelRef.current?.focus();
    if (!open && wasOpen.current) buttonRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  if (open) {
    return (
      <aside
        ref={panelRef}
        tabIndex={-1}
        aria-label="Project chat"
        className={styles.panel}
        data-motion=""
        onKeyDown={(e) => {
          if (e.key === "Escape") setOpen(false);
        }}
      >
        <ChatPanel
          projectId={project.id}
          title={channel}
          actions={
            <Button variant="ghost" aria-label="Close chat" onClick={() => setOpen(false)}>
              ×
            </Button>
          }
        />
      </aside>
    );
  }

  return (
    <button ref={buttonRef} type="button" className={styles.button} aria-expanded={false} onClick={() => setOpen(true)}>
      <img src={avatar} alt="" className={styles.avatar} data-motion="" />
      <span className={styles.text}>
        <span className={styles.channel}>{channel}</span>
        <span className={styles.waiting}>
          {waiting > 0 ? `${waiting} ${waiting === 1 ? "question" : "questions"} waiting` : "Chat with Phil"}
        </span>
      </span>
      {waiting > 0 && <StatusShape column="needs" size={10} />}
    </button>
  );
}
