import { useState } from "react";
import { api } from "../api";
import { safeHref } from "../format";
import { useProjectContext } from "../pages/ProjectLayout";
import { Button } from "../ui/Button";
import { FormAlert } from "./fields";
import { cleanLinks, LinksEditor, linksProblem, type Link } from "./LinksEditor";
import styles from "./ProjectLinksPage.module.css";

/**
 * The project's Docs and links tab: its links, each opening in a new tab, and an Edit mode that saves the list
 * through the project. Only http(s) URLs become links; anything else shows as text.
 */
export function ProjectLinksPage() {
  const { project, replaceProject } = useProjectContext();
  const [draft, setDraft] = useState<Link[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const edit = (links: Link[]) => {
    setDraft(links);
    setError(null);
  };

  async function save(links: Link[]) {
    const problem = linksProblem(links);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      replaceProject(await api.updateProject(project.id, { links: cleanLinks(links) }));
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not save the links");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className={styles.card} aria-labelledby="links-title">
      <div className={styles.head}>
        <div className={styles.headText}>
          <h1 id="links-title" className={styles.title}>
            Docs and links
          </h1>
          <p className={styles.description}>Pages about {project.name}: docs, designs, the live site.</p>
        </div>
        {draft === null && project.links.length > 0 && (
          <Button variant="outline" onClick={() => edit(project.links)}>
            Edit links
          </Button>
        )}
      </div>
      {draft !== null ? (
        <form
          className={styles.editor}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void save(draft);
          }}
        >
          <LinksEditor value={draft} onChange={setDraft} />
          <div className={styles.buttons}>
            {error && <FormAlert>{error}</FormAlert>}
            <Button variant="outline" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" disabled={saving} aria-busy={saving}>
              {saving ? "Saving…" : "Save links"}
            </Button>
          </div>
        </form>
      ) : project.links.length === 0 ? (
        <div className={styles.empty}>
          <p>No links yet.</p>
          <button type="button" className={styles.add} onClick={() => edit([{ name: "", url: "" }])}>
            <span aria-hidden="true">+ </span>Add a link
          </button>
        </div>
      ) : (
        <ul className={styles.list}>
          {project.links.map((link, index) => {
            const href = safeHref(link.url);
            return (
              <li key={index} className={styles.row}>
                {href ? (
                  <a className={styles.name} href={href} target="_blank" rel="noopener noreferrer">
                    {link.name}
                  </a>
                ) : (
                  <span className={styles.name}>{link.name}</span>
                )}
                <span className={styles.url}>{link.url}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
