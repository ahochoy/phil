import { Link } from "react-router";
import styles from "./NotFound.module.css";

/** Shown for an address or an item that doesn't exist. */
export function NotFound({ message = "That page doesn't exist." }: { message?: string }) {
  return (
    <div className={styles.page}>
      <p className={styles.message}>{message}</p>
      <Link to="/" className={styles.link}>
        Home
      </Link>
    </div>
  );
}
