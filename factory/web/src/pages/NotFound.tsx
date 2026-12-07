import { Link } from "react-router";
import styles from "./NotFound.module.css";

/**
 * Shown for an address or an item that doesn't exist. `alert` announces the message, for a load that failed
 * while the reader was waiting on it.
 */
export function NotFound({ message = "That page doesn't exist.", alert = false }: { message?: string; alert?: boolean }) {
  const heading = <h1 className={styles.message}>{message}</h1>;
  return (
    <div className={styles.page}>
      {alert ? <div role="alert">{heading}</div> : heading}
      <Link to="/" className={styles.link}>
        Home
      </Link>
    </div>
  );
}
