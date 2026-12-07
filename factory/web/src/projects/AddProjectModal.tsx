import { Modal, Textarea, TextInput } from "@mantine/core";
import { useEffect, useState, type FormEvent } from "react";
import { api, type Project, type ProjectInput, type SourceKind } from "../api";
import { Button } from "../ui/Button";
import { ProjectIcon, type IconName } from "../ui/ProjectIcon";
import styles from "./AddProjectModal.module.css";
import { fieldClasses, FormAlert, monoFieldClasses } from "./fields";
import { IconPicker } from "./IconPicker";
import { cleanLinks, LinksEditor, linksProblem, type Link } from "./LinksEditor";
import { TicketSourceFields } from "./TicketSourceFields";

type Values = {
  name: string;
  repo: string;
  description: string;
  icon: IconName;
  sourceKind: SourceKind;
  sourceRef: string;
  sourceParentRef: string;
  contextMd: string;
  links: Link[];
};

const blank: Values = {
  name: "",
  repo: "",
  description: "",
  icon: "pebble",
  sourceKind: "github",
  sourceRef: "",
  sourceParentRef: "",
  contextMd: "",
  links: [],
};

/** What happens when the project is created, as the factory does it. */
const ON_CREATE = ["A chat opens for the project", "Phil reads new tickets with the label", "The board fills as tickets arrive"];

/**
 * A new project's input. The rest (spec, policy, models, budget, registries, ticket sync) starts at the defaults
 * and is set in the project's Settings; the defaults are stored as the keys being absent, so settings is empty.
 */
function toInput(values: Values): ProjectInput {
  const parent = values.sourceKind === "linear" ? values.sourceParentRef.trim() : "";
  return {
    name: values.name,
    sourceKind: values.sourceKind,
    sourceRef: values.sourceRef,
    ...(parent ? { sourceParentRef: parent } : {}),
    repo: values.repo,
    status: "active",
    specMd: "",
    contextMd: values.contextMd,
    policyMd: "",
    settings: {},
    icon: values.icon,
    description: values.description,
    links: cleanLinks(values.links),
  };
}

type Props = {
  opened: boolean;
  onClose: () => void;
  /** Called with the new project once the server has created it. */
  onCreated: (project: Project) => void;
};

/** Add project: the fields a project needs to start, with a live preview. The server's messages are shown as they come. */
export function AddProjectModal({ opened, onClose, onCreated }: Props) {
  const [values, setValues] = useState<Values>(blank);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Each opening starts clean.
  useEffect(() => {
    if (!opened) return;
    setValues(blank);
    setError(null);
  }, [opened]);

  const set = <K extends keyof Values>(key: K, value: Values[K]) => setValues((v) => ({ ...v, [key]: value }));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const problem = linksProblem(values.links);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      onCreated(await api.createProject(toInput(values)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not create the project");
    } finally {
      setSaving(false);
    }
  }

  const name = values.name.trim();

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title="Add project"
      size={980}
      classNames={{ content: styles.content, header: styles.header, title: styles.title, body: styles.body, close: styles.close }}
      // The design's close is a small ×, not Mantine's 16 px icon.
      closeButtonProps={{ "aria-label": "Close", iconSize: 12 }}
    >
      <form onSubmit={submit} noValidate>
        <div className={styles.columns}>
          <div className={styles.fields}>
            <div className={styles.pair}>
              {/* data-autofocus: the modal opens on its first field, not on the close button. */}
              <TextInput label="Name" data-autofocus classNames={fieldClasses} value={values.name} onChange={(e) => set("name", e.currentTarget.value)} />
              <TextInput
                label="Repository"
                description="owner/name"
                classNames={monoFieldClasses}
                value={values.repo}
                onChange={(e) => set("repo", e.currentTarget.value)}
              />
            </div>
            <TextInput
              label="Description"
              description="only you see this"
              classNames={fieldClasses}
              value={values.description}
              onChange={(e) => set("description", e.currentTarget.value)}
            />
            <fieldset className={styles.group}>
              <legend className={styles.legend}>
                <span>Icon</span>
                <span className={styles.legendHint}>white until something needs you</span>
              </legend>
              <IconPicker value={values.icon} onChange={(icon) => set("icon", icon)} />
            </fieldset>
            <TicketSourceFields
              kind={values.sourceKind}
              sourceRef={values.sourceRef}
              parentRef={values.sourceParentRef}
              onKind={(kind) => set("sourceKind", kind)}
              onRef={(ref) => set("sourceRef", ref)}
              onParent={(ref) => set("sourceParentRef", ref)}
            />
            <Textarea
              label="Instructions for Phil"
              description="optional"
              placeholder="Anything Phil and the agents should know before working on this project: conventions, things to avoid, how to test."
              rows={4}
              resize="vertical"
              classNames={fieldClasses}
              value={values.contextMd}
              onChange={(e) => set("contextMd", e.currentTarget.value)}
            />
            <fieldset className={styles.group}>
              <legend className={styles.legend}>
                <span>Docs and links</span>
                <span className={styles.legendHint}>optional</span>
              </legend>
              <LinksEditor value={values.links} onChange={(links) => set("links", links)} />
            </fieldset>
          </div>
          <aside aria-label="Preview" className={styles.aside}>
            <span className={styles.caption}>PREVIEW</span>
            <div className={styles.preview}>
              <div className={styles.previewTop}>
                <span className={styles.previewName}>
                  <span data-testid="preview-icon" data-icon={values.icon} className={styles.previewIcon}>
                    <ProjectIcon name={values.icon} tone="default" size={20} />
                  </span>
                  {name || "New project"}
                </span>
                <span className={styles.newChip}>New</span>
              </div>
              <div className={styles.previewBar} aria-hidden="true" />
              <span className={styles.previewText}>
                No work yet. Phil starts when a ticket gets the <code>phil</code> label, or when you ask in # {name || "the project"}.
              </span>
            </div>
            <div className={styles.steps}>
              <span className={styles.caption}>WHEN YOU CREATE IT</span>
              <ul>
                {ON_CREATE.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ul>
            </div>
          </aside>
        </div>
        <div className={styles.footer}>
          {error && <FormAlert>{error}</FormAlert>}
          <div className={styles.buttons}>
            <Button variant="outline" className={styles.button} onClick={onClose}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" className={styles.button} disabled={saving} aria-busy={saving}>
              {saving ? "Creating…" : "Create project"}
            </Button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
