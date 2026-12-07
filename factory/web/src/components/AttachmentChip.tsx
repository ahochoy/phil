import { attachmentUrl, type AttachmentRef } from "../api";
import styles from "./AttachmentChip.module.css";

/** "184 KB", "2.4 MB": whole numbers up to a megabyte, one decimal after. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "2,431 lines". */
export function formatLines(lines: number): string {
  return `${lines.toLocaleString("en-US")} ${lines === 1 ? "line" : "lines"}`;
}

/** A file waiting in the composer: its name and size, a spinner while it uploads, the server's refusal if it failed, and a × to drop it. */
export function AttachmentChip({
  name,
  size,
  state,
  error,
  onRemove,
}: {
  name: string;
  size: number;
  state: "uploading" | "ready" | "error";
  error?: string;
  onRemove: () => void;
}) {
  return (
    <li className={`${styles.chip} ${state === "error" ? styles.failed : ""}`}>
      {state === "uploading" && <span className={styles.spinner} role="status" aria-label="Uploading" />}
      <span className={styles.name}>{name}</span>
      <span className={styles.meta}>{formatSize(size)}</span>
      {state === "error" && (
        <span className={styles.error} role="alert">
          {error}
        </span>
      )}
      <button type="button" className={styles.remove} aria-label="Remove" title={`Remove ${name}`} onClick={onRemove}>
        ×
      </button>
    </li>
  );
}

/** A file on a sent message: an image as a thumbnail, a text file as a chip, either opening the file in a new tab. */
export function SentAttachment({ attachment }: { attachment: AttachmentRef }) {
  const href = attachmentUrl(attachment.id);
  if (attachment.kind === "image") {
    return (
      <a href={href} target="_blank" rel="noreferrer" className={styles.thumbLink}>
        <img src={href} alt={attachment.name} className={styles.thumb} />
      </a>
    );
  }
  return (
    <a href={href} target="_blank" rel="noreferrer" className={`${styles.chip} ${styles.sent}`}>
      <span className={styles.name}>{attachment.name}</span>
      <span className={styles.meta}>
        {formatSize(attachment.size)}
        {attachment.lines !== null && ` · ${formatLines(attachment.lines)}`}
      </span>
    </a>
  );
}
