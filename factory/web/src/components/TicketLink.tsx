import { safeHref } from "../format";
import styles from "./TicketLink.module.css";

/** A ticket's key as an external link, or plain text when its URL is not http(s). */
export function TicketLink({ url, label }: { url: string; label: string }) {
  const href = safeHref(url);
  if (!href) return <span>{label}</span>;
  return (
    <a className={styles.link} href={href} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
}
