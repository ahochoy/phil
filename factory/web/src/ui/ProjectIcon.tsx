import bean from "../assets/project-icons/bean.svg";
import cloud from "../assets/project-icons/cloud.svg";
import clover from "../assets/project-icons/clover.svg";
import drop from "../assets/project-icons/drop.svg";
import kidney from "../assets/project-icons/kidney.svg";
import pebble from "../assets/project-icons/pebble.svg";
import star from "../assets/project-icons/star.svg";
import wave from "../assets/project-icons/wave.svg";
import styles from "./ProjectIcon.module.css";

export type IconName = "pebble" | "bean" | "drop" | "clover" | "cloud" | "kidney" | "star" | "wave";
export const ICON_NAMES: IconName[] = ["pebble", "bean", "drop", "clover", "cloud", "kidney", "star", "wave"];

const URLS: Record<IconName, string> = { pebble, bean, drop, clover, cloud, kidney, star, wave };

type Tone = "default" | "needs" | "review" | "archived";
const TONE_COLOR: Record<Tone, string> = {
  default: "var(--text-1)",
  needs: "var(--red)",
  review: "var(--yellow)",
  archived: "var(--done)",
};

/** The SVGs are drawn as a mask over a block of `currentColor`, so the tone colours them. */
export function ProjectIcon({ name, tone, size = 16 }: { name: IconName; tone: Tone; size?: number }) {
  const mask = `url("${URLS[name]}")`;
  return (
    <span
      aria-hidden="true"
      className={styles.icon}
      style={{ color: TONE_COLOR[tone], width: size, height: size, maskImage: mask, WebkitMaskImage: mask }}
    />
  );
}
