import { TextInput } from "@mantine/core";
import { useState } from "react";
import { safeHref } from "../format";
import formStyles from "./form.module.css";
import styles from "./LinksEditor.module.css";

export type Link = { name: string; url: string };

/** The rows worth saving: trimmed, with the rows left entirely blank dropped. */
export function cleanLinks(links: Link[]): Link[] {
  return links.map((link) => ({ name: link.name.trim(), url: link.url.trim() })).filter((link) => link.name !== "" || link.url !== "");
}

const badUrl = (url: string) => url.trim() !== "" && safeHref(url.trim()) === null;

/** Why the links can't be saved, or null. Only http(s) URLs are kept, as the server requires. */
export function linksProblem(links: Link[]): string | null {
  const clean = cleanLinks(links);
  if (clean.some((link) => link.url === "" || safeHref(link.url) === null)) return "A link must start with http:// or https://.";
  if (clean.some((link) => link.name === "")) return "Give each link a name.";
  return null;
}

/**
 * Name and URL rows, with "+ Add a link" and a remove button on each row. A URL that isn't http(s) is marked
 * once the user leaves it; the form refuses to save it (see `linksProblem`).
 */
export function LinksEditor({ value, onChange }: { value: Link[]; onChange: (links: Link[]) => void }) {
  // Rows whose URL the user has left, so a half-typed URL isn't marked while they type.
  const [left, setLeft] = useState<Set<number>>(new Set());
  const change = (index: number, patch: Partial<Link>) => onChange(value.map((link, i) => (i === index ? { ...link, ...patch } : link)));
  const remove = (index: number) => {
    onChange(value.filter((_, i) => i !== index));
    setLeft(new Set([...left].filter((i) => i !== index).map((i) => (i > index ? i - 1 : i))));
  };

  return (
    <div className={styles.links}>
      {value.map((link, index) => {
        const invalid = left.has(index) && badUrl(link.url);
        return (
          <div key={index} className={styles.row}>
            <TextInput
              aria-label={`Link name ${index + 1}`}
              placeholder="Name"
              classNames={{ input: formStyles.input }}
              value={link.name}
              onChange={(event) => change(index, { name: event.currentTarget.value })}
            />
            <TextInput
              aria-label={`Link URL ${index + 1}`}
              placeholder="https://"
              classNames={{ input: `${formStyles.input} ${formStyles.mono}` }}
              value={link.url}
              error={invalid}
              onBlur={() => setLeft(new Set(left).add(index))}
              onChange={(event) => change(index, { url: event.currentTarget.value })}
            />
            <button type="button" className={styles.remove} aria-label={`Remove link ${index + 1}`} onClick={() => remove(index)}>
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
        );
      })}
      <button type="button" className={styles.add} onClick={() => onChange([...value, { name: "", url: "" }])}>
        <span aria-hidden="true">+ </span>Add a link
      </button>
    </div>
  );
}
