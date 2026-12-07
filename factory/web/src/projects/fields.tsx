import styles from "./form.module.css";

/** Mantine input class names that put the project forms' fields on the design: label left, hint right, input below. */
export const fieldClasses = {
  root: styles.field,
  label: styles.label,
  description: styles.hint,
  wrapper: styles.wrapper,
  input: styles.input,
  error: styles.error,
};

/** The same, with the input in the mono face (refs, URLs, model names). */
export const monoFieldClasses = { ...fieldClasses, input: `${styles.input} ${styles.mono}` };

/** A smaller label, as the fields under the ticket source cards have. */
const subHint = `${styles.hint} ${styles.subHint}`;
export const subMonoFieldClasses = { ...monoFieldClasses, label: styles.subLabel, description: subHint };

/** A validation or save error, shown next to the form's buttons. */
export function FormAlert({ children }: { children: string }) {
  return (
    <p role="alert" className={styles.alert}>
      <span aria-hidden="true" className={styles.alertMark}>
        ▲
      </span>
      {children}
    </p>
  );
}
