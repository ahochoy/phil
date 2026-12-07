import { Link } from "react-router";
import styles from "./NotFound.module.css";

/** Shown for an address or an item that doesn't exist. */
export function NotFound({ message = "That page doesn't exist." }: { message?: string }) {
  return (
    <div className={styles.page}>
      <h1 className={styles.message}>{message}</h1>
      <Link to="/" className={styles.link}>
        Home
      </Link>
    </div>
  );
}
