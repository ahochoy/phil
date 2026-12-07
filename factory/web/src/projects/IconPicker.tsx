import { ICON_NAMES, ProjectIcon, type IconName } from "../ui/ProjectIcon";
import styles from "./IconPicker.module.css";

/** The eight project icons as toggle buttons, each named by its icon; the chosen one is pressed. */
export function IconPicker({ value, onChange }: { value: IconName; onChange: (icon: IconName) => void }) {
  return (
    <div className={styles.icons}>
      {ICON_NAMES.map((name) => (
        <button key={name} type="button" className={styles.icon} aria-label={name} aria-pressed={name === value} onClick={() => onChange(name)}>
          <ProjectIcon name={name} tone="default" size={24} />
        </button>
      ))}
    </div>
  );
}
