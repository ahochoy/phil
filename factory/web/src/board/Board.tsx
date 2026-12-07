import type { ReactNode } from "react";
import { Link } from "react-router";
import type { Project, QueueItem } from "../api";
import { COLUMNS, type Column as ColumnName } from "../ui/columns";
import styles from "./Board.module.css";
import { DoneRow } from "./cards/DoneRow";
import { IncomingCard } from "./cards/IncomingCard";
import { NeedsCard } from "./cards/NeedsCard";
import { NextUpRow } from "./cards/NextUpRow";
import { ProgressCard } from "./cards/ProgressCard";
import { ReviewCard } from "./cards/ReviewCard";
import { Column } from "./Column";
import { ColumnToolbar } from "./ColumnToolbar";
import { DONE_WINDOWS, placeItems } from "./model";
import { useBoardPrefs } from "./useBoardPrefs";
import { useLiveLines } from "./useLiveLines";

export type BoardProps = {
  items: QueueItem[];
  project: Project;
  onOpenItem(id: string): void;
  /** Called after a card changed an item (Queue, Retry), so the items can be read again. */
  onChanged?(): void;
  /** Opens the project chat; without it, cards don't offer Reply in chat. */
  onReplyInChat?(): void;
  /** Room to leave after the last column (a CSS length), so it can scroll out from under the open chat. */
  reserveRight?: string | null;
};

/** A project's items in six status columns, with the column toggles and the Done window above them. */
export function Board({ items, project, onOpenItem, onChanged, onReplyInChat, reserveRight }: BoardProps) {
  const prefs = useBoardPrefs(project.id);
  const now = Date.now();
  const placed = placeItems(items, prefs.window, now);
  const live = useLiveLines(placed.progress.map((item) => item.id));
  const windowLabel = (DONE_WINDOWS.find((w) => w.value === prefs.window)?.label ?? "").replace(/^Last /, "");
  const card = { now, onOpen: onOpenItem };

  const content: Record<ColumnName, ReactNode> = {
    incoming: placed.incoming.map((item) => (
      <IncomingCard key={item.id} item={item} onChanged={onChanged} {...card} />
    )),
    next: (
      <>
        {placed.next.length > 0 && (
          <p className={styles.note}>
            <span>In this order</span>
            <span>1 at a time</span>
          </p>
        )}
        <ol className={styles.list}>
          {placed.next.map((item, index) => (
            <NextUpRow key={item.id} item={item} position={index + 1} {...card} />
          ))}
        </ol>
      </>
    ),
    progress: placed.progress.map((item) => (
      <ProgressCard key={item.id} item={item} lines={live[item.id] ?? []} onOpen={onOpenItem} />
    )),
    needs: placed.needs.map((item) => (
      <NeedsCard key={item.id} item={item} onChanged={onChanged} onReplyInChat={onReplyInChat} {...card} />
    )),
    review: placed.review.map((item) => <ReviewCard key={item.id} item={item} {...card} />),
    done: (
      <>
        {placed.done.map((item) => (
          <DoneRow key={item.id} item={item} {...card} />
        ))}
        <Link className={styles.history} to={`/projects/${encodeURIComponent(project.id)}/history`}>
          See all in History
        </Link>
      </>
    ),
  };

  return (
    <div className={styles.board}>
      <ColumnToolbar hidden={prefs.hidden} onToggle={prefs.toggle} window={prefs.window} onWindow={prefs.setWindow} />
      <div className={styles.columns}>
        {COLUMNS.map((column) => (
          <Column
            key={column}
            column={column}
            count={placed[column].length}
            countLabel={column === "done" ? `${placed.done.length} · ${windowLabel}` : undefined}
            collapsed={prefs.hidden.has(column)}
            onToggle={() => prefs.toggle(column)}
          >
            {content[column]}
          </Column>
        ))}
        {reserveRight && <div aria-hidden="true" className={styles.reserve} style={{ flexBasis: reserveRight }} />}
      </div>
    </div>
  );
}
