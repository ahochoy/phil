import { useEffect, useState, type ReactNode } from "react";
import { api, type QueueItem } from "../../api";
import { attentionReason, safeHref } from "../../format";
import { Button } from "../../ui/Button";
import styles from "./Card.module.css";
import { CardNotes } from "./CardNotes";
import { useSteer } from "./useSteer";

/** A waiting run's question. The queue only says the run needs the user, so the item's detail is read for it. */
function useRunQuestion(item: QueueItem): string | null {
  const asking = item.run?.needsYou === true;
  const [question, setQuestion] = useState<string | null>(null);
  useEffect(() => {
    if (!asking) return;
    let live = true;
    api.getItem(item.id).then(
      (detail) => live && setQuestion(detail.run?.question ?? null),
      () => undefined,
    );
    return () => {
      live = false;
    };
    // Read again whenever the item changes.
  }, [asking, item.id, item.updatedAt]);
  return asking ? question : null;
}

/**
 * Blocked on the user. The card says what is needed and offers only what the factory can do about it: Answer
 * when a run's agent is waiting, Answer on the ticket for readiness questions, Retry for a failed build.
 */
export function NeedsCard({
  item,
  now,
  selected,
  onOpen,
  onChanged,
  onReplyInChat,
}: {
  item: QueueItem;
  now: number;
  selected: boolean;
  onOpen(id: string): void;
  onChanged?(): void;
  onReplyInChat?(): void;
}) {
  const question = useRunQuestion(item);
  const { busy, error, steer } = useSteer(item.id, onChanged);
  const run = item.run;
  const ticketHref = safeHref(item.externalUrl);
  const asking = run?.needsYou === true;
  const waiting = !asking && item.state === "waiting";
  const canRetry = item.state === "failed" && run !== null;

  let what: ReactNode = null;
  if (asking) what = <p className={styles.question}>{question ?? "The agent is waiting on you."}</p>;
  else if (waiting && item.openQuestions.length > 0)
    what = (
      <ul className={styles.questions}>
        {item.openQuestions.map((q, i) => (
          <li key={i}>{q}</li>
        ))}
      </ul>
    );
  else if (waiting) what = <p className={styles.question}>Phil has questions on the ticket.</p>;
  else if (item.needsAttention) what = <p className={styles.question}>{attentionReason(item.needsAttention)}</p>;
  else if (item.state === "failed") what = <p className={styles.question}>{run?.outcome || "The build failed."}</p>;

  return (
    <article className={[styles.card, styles.needs, selected && styles.selected].filter(Boolean).join(" ")}>
      <span className={styles.key}>{item.externalKey}</span>
      <button type="button" className={styles.title} onClick={() => onOpen(item.id)}>
        {item.title}
      </button>
      {what}
      <div className={styles.actions}>
        {asking && (
          <Button variant="primary" className={styles.answer} onClick={() => onOpen(item.id)}>
            Answer
          </Button>
        )}
        {waiting && ticketHref && (
          <a className={styles.ticketLink} href={ticketHref} target="_blank" rel="noopener noreferrer">
            Answer on the ticket
          </a>
        )}
        {canRetry && (
          <Button variant="outline" className={styles.onRed} disabled={busy} onClick={() => void steer("retry")}>
            Retry
          </Button>
        )}
        {onReplyInChat && (
          <Button variant="outline" className={styles.onRed} onClick={onReplyInChat}>
            Reply in chat
          </Button>
        )}
      </div>
      {error && <p className={styles.error}>{error}</p>}
      <CardNotes item={item} now={now} />
    </article>
  );
}
