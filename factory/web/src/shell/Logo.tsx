import { Link } from "react-router";
import styles from "./Logo.module.css";

/** The yellow φ and the word "phil". It links to Home. */
export function Logo() {
  return (
    <Link to="/" aria-label="Phil, home" className={styles.logo}>
      <span aria-hidden="true" className={styles.mark}>
        φ
      </span>
      <span aria-hidden="true" className={styles.word}>
        phil
      </span>
    </Link>
  );
}
