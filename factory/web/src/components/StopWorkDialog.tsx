import { Checkbox, Modal, Select, Textarea } from "@mantine/core";
import { useEffect, useState } from "react";
import { api, ApiError, type TicketStatus } from "../api";
import { Button } from "../ui/Button";
import styles from "./StopWorkDialog.module.css";

type Props = {
  itemId: string;
  /** The ticket's key (ENG-1), for the title. */
  itemKey: string;
  opened: boolean;
  onClose: () => void;
  /** Called once the server has stopped the item; the caller closes the dialog and refreshes. */
  onStopped: () => void;
};

/** Stop work on an item: a reason (the ticket's comment), the status to leave the ticket in, and whether Phil keeps it queued. */
export function StopWorkDialog({ itemId, itemKey, opened, onClose, onStopped }: Props) {
  const [reason, setReason] = useState("");
  const [statuses, setStatuses] = useState<TicketStatus[]>([]);
  const [statusId, setStatusId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [keepInQueue, setKeepInQueue] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Each opening starts clean and reads the ticket's statuses again.
  useEffect(() => {
    if (!opened) return;
    let current = true;
    setReason("");
    setKeepInQueue(false);
    setError(null);
    setStatusError(null);
    setStatuses([]);
    setStatusId(null);
    setLoading(true);
    api
      .getTicketStatuses(itemId)
      .then((read) => {
        if (!current) return;
        setStatuses(read.statuses);
        setStatusId(read.defaultStatusId);
      })
      .catch((err) => {
        if (current) setStatusError(err instanceof ApiError ? err.message : "Couldn't read the ticket's statuses. The ticket's status will stay as it is.");
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [opened, itemId]);

  async function stop() {
    setBusy(true);
    setError(null);
    try {
      await api.stopWork(itemId, { reason: reason.trim(), statusId, keepInQueue });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't reach the server. Try again.");
      return;
    } finally {
      setBusy(false);
    }
    onStopped();
  }

  return (
    <Modal opened={opened} onClose={onClose} title={`Stop work on ${itemKey}`} classNames={{ content: styles.content, header: styles.header, title: styles.title }}>
      <div className={styles.body}>
        <Textarea label="Reason" description="Phil posts this on the ticket." required rows={3} resize="vertical" value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
        <Select
          label="Ticket status"
          placeholder={loading ? "Loading…" : "Leave the status as it is"}
          data={statuses.map((s) => ({ value: s.id, label: s.name }))}
          value={statusId}
          onChange={setStatusId}
          disabled={loading}
          clearable
        />
        {statusError && (
          <p role="alert" className={styles.note}>
            {statusError}
          </p>
        )}
        <Checkbox label="Keep it in Phil's queue" checked={keepInQueue} onChange={(e) => setKeepInQueue(e.currentTarget.checked)} />
        {error && (
          <p role="alert" className={styles.error}>
            <span aria-hidden="true" className={styles.mark}>
              ▲
            </span>
            {error}
          </p>
        )}
        <div className={styles.buttons}>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy || loading || reason.trim() === ""} aria-busy={busy} onClick={() => void stop()}>
            Stop work
          </Button>
        </div>
      </div>
    </Modal>
  );
}
