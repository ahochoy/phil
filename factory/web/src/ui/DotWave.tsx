import styles from "./DotWave.module.css";

type Variant = "thinking" | "loading" | "progress";

// Dot count, size (px) and colour per variant, from HANDOFF.md section 3 and Motion.dc.html.
const SPEC: Record<Variant, { count: number; size: number; height: number; color: string }> = {
  thinking: { count: 12, size: 4, height: 20, color: "var(--blue)" },
  loading: { count: 9, size: 3, height: 15, color: "var(--text-2)" },
  progress: { count: 30, size: 4, height: 20, color: "var(--blue)" },
};

/** A row of dots on a sine wave. `percent` only matters for the progress variant. */
export function DotWave({ variant, percent = 0 }: { variant: Variant; percent?: number }) {
  const { count, size, height, color } = SPEC[variant];
  const litCount = variant === "progress" ? Math.round((count * Math.min(100, Math.max(0, percent))) / 100) : count;
  return (
    <span aria-hidden="true" className={styles.wave} style={{ height }}>
      {Array.from({ length: count }, (_, i) => {
        const lit = i < litCount;
        return (
          <i
            key={i}
            data-dot={lit ? "lit" : "dim"}
            data-motion=""
            className={styles.dot}
            style={{
              width: size,
              height: size,
              background: lit ? color : "var(--border-4)",
              animationDelay: `${(-0.09 * i).toFixed(2)}s`,
            }}
          />
        );
      })}
    </span>
  );
}
