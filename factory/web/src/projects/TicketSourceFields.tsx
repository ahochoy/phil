import { TextInput } from "@mantine/core";
import { useId } from "react";
import type { SourceKind } from "../api";
import { subMonoFieldClasses } from "./fields";
import styles from "./TicketSourceFields.module.css";

const SOURCES: { kind: SourceKind; name: string; mark: string; note: string }[] = [
  { kind: "linear", name: "Linear", mark: "LN", note: "A team or project" },
  { kind: "github", name: "GitHub Issues", mark: "GH", note: "A repository's issues" },
];

type Props = {
  kind: SourceKind;
  sourceRef: string;
  parentRef: string;
  onKind: (kind: SourceKind) => void;
  onRef: (ref: string) => void;
  onParent: (ref: string) => void;
};

/**
 * Where a project's tickets come from: Linear or GitHub Issues, as cards, and the fields each one needs. The
 * factory can't tell whether a source is connected, so the cards say nothing about it. The label that starts
 * work is always `phil`, so it's stated rather than asked for.
 */
export function TicketSourceFields({ kind, sourceRef, parentRef, onKind, onRef, onParent }: Props) {
  const id = useId();
  return (
    <fieldset className={styles.fieldset}>
      <legend className={styles.legend}>Ticket source</legend>
      <div className={styles.cards}>
        {SOURCES.map((source) => (
          <button
            key={source.kind}
            type="button"
            className={styles.card}
            aria-pressed={source.kind === kind}
            aria-labelledby={`${id}-${source.kind}`}
            aria-describedby={`${id}-${source.kind}-note`}
            onClick={() => onKind(source.kind)}
          >
            <span className={styles.name}>
              <span aria-hidden="true" className={styles.mark}>
                {source.mark}
              </span>
              <span id={`${id}-${source.kind}`}>{source.name}</span>
            </span>
            <span id={`${id}-${source.kind}-note`} className={styles.note}>
              {source.note}
            </span>
          </button>
        ))}
      </div>
      <div className={styles.fields}>
        {kind === "github" ? (
          <TextInput
            label="Repository issues"
            description="owner/name"
            classNames={subMonoFieldClasses}
            value={sourceRef}
            onChange={(event) => onRef(event.currentTarget.value)}
          />
        ) : (
          <>
            <TextInput
              label="Team or project"
              description="UUID"
              classNames={subMonoFieldClasses}
              value={sourceRef}
              onChange={(event) => onRef(event.currentTarget.value)}
            />
            <TextInput
              label="Parent team"
              description="for a project"
              classNames={subMonoFieldClasses}
              value={parentRef}
              onChange={(event) => onParent(event.currentTarget.value)}
            />
          </>
        )}
      </div>
      <p className={styles.label}>
        Phil starts work when a ticket gets the <code>phil</code> label.
      </p>
    </fieldset>
  );
}
