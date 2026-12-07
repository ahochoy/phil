import { Checkbox, NativeSelect, Radio, Textarea, TextInput } from "@mantine/core";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { api, STEPS, type Project, type ProjectInput, type Registry, type SourceKind, type Step, type TicketStatus, type TicketSyncSettings } from "../api";
import { useProjectContext } from "../pages/ProjectLayout";
import { Button } from "../ui/Button";
import type { IconName } from "../ui/ProjectIcon";
import { fieldClasses, FormAlert, monoFieldClasses } from "./fields";
import { IconPicker } from "./IconPicker";
import { cleanLinks, LinksEditor, linksProblem, type Link } from "./LinksEditor";
import styles from "./ProjectSettingsPage.module.css";
import { TicketSourceFields } from "./TicketSourceFields";

type Values = {
  name: string;
  sourceKind: SourceKind;
  sourceRef: string;
  sourceParentRef: string;
  repo: string;
  status: "active" | "paused";
  specMd: string;
  contextMd: string;
  policyMd: string;
  models: Record<Step, string>;
  actionMode: "cautious" | "trusted";
  buildBudget: string;
  registries: Registry[];
  icon: IconName;
  description: string;
  links: Link[];
};

const DEFAULT_BUILD_BUDGET = 5;
// In the order the page lists them, which is also the order they are saved in.
const REGISTRIES: { id: Registry; label: string }[] = [
  { id: "npm", label: "npm" },
  { id: "pypi", label: "PyPI" },
  { id: "crates", label: "crates.io" },
  { id: "go", label: "Go" },
  { id: "rubygems", label: "RubyGems" },
];

const emptyModels = (): Record<Step, string> => ({
  converse: "",
  readiness: "",
  triage: "",
  classify_mention: "",
  match_ticket: "",
  plan: "",
  build: "",
  review: "",
  review_strong: "",
});

function fromProject(project: Project): Values {
  return {
    name: project.name,
    sourceKind: project.sourceKind,
    sourceRef: project.sourceRef,
    sourceParentRef: project.sourceParentRef ?? "",
    repo: project.repo,
    status: project.status,
    specMd: project.specMd,
    contextMd: project.contextMd,
    policyMd: project.policyMd,
    models: { ...emptyModels(), ...project.settings.models },
    actionMode: project.settings.actionMode ?? "cautious",
    buildBudget: String(project.settings.buildBudgetUsd ?? DEFAULT_BUILD_BUDGET),
    registries: project.settings.registries ?? [],
    icon: project.icon,
    description: project.description,
    links: project.links,
  };
}

/** The Ticket sync section's state: the mapping in use, and whether it was changed on this page. */
type SyncState = { settings: TicketSyncSettings; dirty: boolean };

function toPatch(values: Values, existing: Project, sync: SyncState | null): Partial<ProjectInput> {
  const models: Partial<Record<Step, string>> = {};
  for (const step of STEPS) if (values.models[step].trim()) models[step] = values.models[step].trim();
  // settings replaces the whole object on the server: keep the parts this page does not edit.
  const { models: _old, actionMode: _oldMode, buildBudgetUsd: _oldBudget, registries: _oldRegistries, ticketSync: oldSync, ...rest } = existing.settings;
  // Like the budget, the default mapping is stored as the key being absent, unless the project already saved one
  // or it was changed here. When the statuses could not be loaded the saved mapping is passed on as it was.
  const ticketSync = sync ? (oldSync !== undefined || sync.dirty ? sync.settings : undefined) : oldSync;
  // The default budget is stored as the key being absent, unless the project already had one set. The server
  // checks the amount; the page only passes on what was typed.
  const budget = Number(values.buildBudget);
  const keepBudget = existing.settings.buildBudgetUsd !== undefined || budget !== DEFAULT_BUILD_BUDGET;
  // Cautious is the default, so it is stored as the key being absent.
  const settings = {
    ...rest,
    ...(Object.keys(models).length > 0 ? { models } : {}),
    ...(values.actionMode === "trusted" ? { actionMode: "trusted" as const } : {}),
    ...(keepBudget ? { buildBudgetUsd: budget } : {}),
    ...(ticketSync ? { ticketSync } : {}),
    ...(values.registries.length > 0 ? { registries: REGISTRIES.map((r) => r.id).filter((id) => values.registries.includes(id)) } : {}),
  };
  const parent = values.sourceKind === "linear" ? values.sourceParentRef.trim() : "";
  return {
    name: values.name,
    sourceKind: values.sourceKind,
    sourceRef: values.sourceRef,
    sourceParentRef: parent || null,
    repo: values.repo,
    // An archived project stays paused until it is unarchived, so its status is never sent from here.
    ...(existing.archivedAt === null ? { status: values.status } : {}),
    specMd: values.specMd,
    contextMd: values.contextMd,
    policyMd: values.policyMd,
    settings,
    icon: values.icon,
    description: values.description,
    links: cleanLinks(values.links),
  };
}

const message = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

/**
 * A project's Settings tab: everything about the project, saved together, plus Archive (or Unarchive), which
 * takes effect at once. The server's messages are shown as they come.
 */
export function ProjectSettingsPage() {
  const { project, replaceProject } = useProjectContext();
  const [values, setValues] = useState<Values>(() => fromProject(project));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [statuses, setStatuses] = useState<TicketStatus[]>([]);
  const [sync, setSync] = useState<SyncState | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const archived = project.archivedAt !== null;
  // Save and Archive never run together: a late save could undo an archive (its copy of the project, or a
  // status that resumes it). The ref blocks a second start before the busy state has re-rendered.
  const inFlight = useRef(false);
  const busy = saving || archiving;

  // The ticket statuses come from the ticket system, so they load apart from the project and may fail alone.
  useEffect(() => {
    let live = true;
    api.getTicketSync(project.id).then(
      (result) => {
        if (!live) return;
        setStatuses(result.statuses);
        setSync({ settings: result.settings, dirty: false });
      },
      (err) => live && setSyncError(message(err, "unknown error")),
    );
    return () => {
      live = false;
    };
  }, [project.id]);

  const set = <K extends keyof Values>(key: K, value: Values[K]) => {
    setValues((v) => ({ ...v, [key]: value }));
    setSaved(false);
  };

  const changeSync = (change: (s: TicketSyncSettings) => TicketSyncSettings) => {
    setSync((s) => (s ? { settings: change(s.settings), dirty: true } : s));
    setSaved(false);
  };
  // A saved status the ticket system no longer has is shown as such, so the select never claims "No status change".
  const statusOptions = (current: string | null) => [
    { value: "", label: "No status change" },
    ...statuses.map((s) => ({ value: s.id, label: s.name })),
    ...(current && !statuses.some((s) => s.id === current) ? [{ value: current, label: "Unknown status (deleted)" }] : []),
  ];
  const syncControls: { key: "building" | "prOpened" | "prMerged"; label: string }[] = [
    { key: "building", label: "Phil starts building" },
    { key: "prOpened", label: "PR opened" },
    { key: "prMerged", label: "PR merged" },
  ];
  const syncDisabled = !sync;

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaved(false);
    // The server checks the upper limit; an empty or non-positive budget is caught here rather than quietly dropped.
    if (values.buildBudget.trim() === "" || !(Number(values.buildBudget) > 0)) {
      setError("Enter a build budget above $0.");
      return;
    }
    const problem = linksProblem(values.links);
    if (problem) {
      setError(problem);
      return;
    }
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      replaceProject(await api.updateProject(project.id, toPatch(values, project, sync)));
      setSync((s) => (s ? { ...s, dirty: false } : s));
      setSaved(true);
    } catch (err) {
      setError(message(err, "could not save the project"));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  async function archive(next: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    setArchiving(true);
    setArchiveError(null);
    try {
      const updated = await api.archiveProject(project.id, next);
      replaceProject(updated);
      // Archiving pauses the project and unarchiving leaves it paused: the Status select follows.
      setValues((v) => ({ ...v, status: updated.status }));
    } catch (err) {
      setArchiveError(message(err, next ? "could not archive the project" : "could not unarchive the project"));
    } finally {
      inFlight.current = false;
      setArchiving(false);
    }
  }

  const sourceName = project.sourceKind === "github" ? `GitHub: ${project.repo}` : "Linear";

  return (
    <div className={styles.page}>
      <div className={styles.intro}>
        <h1 className={styles.title}>Settings</h1>
        <p className={styles.lead}>How Phil works on {project.name}.</p>
      </div>
      <form className={styles.form} onSubmit={submit} noValidate>
        <Card title="Project" description="What the project is called, where its code lives, and how it looks.">
          <div className={styles.row}>
            <div className={styles.pair}>
              <TextInput label="Name" classNames={fieldClasses} value={values.name} onChange={(e) => set("name", e.currentTarget.value)} />
              <TextInput
                label="Repository"
                description="owner/name"
                classNames={monoFieldClasses}
                value={values.repo}
                onChange={(e) => set("repo", e.currentTarget.value)}
              />
            </div>
          </div>
          <div className={styles.row}>
            <TextInput
              label="Description"
              description="only you see this"
              classNames={fieldClasses}
              value={values.description}
              onChange={(e) => set("description", e.currentTarget.value)}
            />
          </div>
          <div className={styles.row}>
            <fieldset className={styles.group}>
              <legend className={styles.legend}>
                <span>Icon</span>
                <span className={styles.legendHint}>white until something needs you</span>
              </legend>
              <IconPicker value={values.icon} onChange={(icon) => set("icon", icon)} />
            </fieldset>
          </div>
          <div className={styles.row}>
            <TicketSourceFields
              kind={values.sourceKind}
              sourceRef={values.sourceRef}
              parentRef={values.sourceParentRef}
              onKind={(kind) => set("sourceKind", kind)}
              onRef={(ref) => set("sourceRef", ref)}
              onParent={(ref) => set("sourceParentRef", ref)}
            />
          </div>
        </Card>

        <Card title="Instructions" description="What Phil and the agents read before working on this project.">
          <div className={styles.row}>
            <Textarea
              label="Instructions for Phil"
              description="conventions, things to avoid, how to test"
              rows={5}
              resize="vertical"
              classNames={fieldClasses}
              value={values.contextMd}
              onChange={(e) => set("contextMd", e.currentTarget.value)}
            />
          </div>
          <div className={styles.row}>
            <Textarea label="Spec" rows={5} resize="vertical" classNames={fieldClasses} value={values.specMd} onChange={(e) => set("specMd", e.currentTarget.value)} />
          </div>
          <div className={styles.row}>
            <Textarea label="Policy" rows={5} resize="vertical" classNames={fieldClasses} value={values.policyMd} onChange={(e) => set("policyMd", e.currentTarget.value)} />
          </div>
        </Card>

        <Card title="Docs and links" description="Pages Phil and you can open from the project's Docs and links tab.">
          <div className={styles.row}>
            <LinksEditor value={values.links} onChange={(links) => set("links", links)} />
          </div>
        </Card>

        <Card title="Ticket sync" description={`How Phil moves tickets in ${sourceName}.`}>
          {syncError && (
            <div className={styles.row}>
              <p role="alert" className={styles.warning}>
                Couldn't load the ticket statuses: {syncError}. Ticket sync can't be changed now; the rest of the page still saves.
              </p>
            </div>
          )}
          <div className={styles.row}>
            <div className={styles.triple}>
              {syncControls.map(({ key, label }) => (
                <NativeSelect
                  key={key}
                  label={label}
                  classNames={fieldClasses}
                  data={statusOptions(sync?.settings[key] ?? null)}
                  disabled={syncDisabled}
                  value={sync?.settings[key] ?? ""}
                  onChange={(e) => {
                    const value = e.currentTarget.value || null;
                    changeSync((s) => ({ ...s, [key]: value }));
                  }}
                />
              ))}
            </div>
          </div>
          <div className={styles.row}>
            <div className={styles.failure}>
              <Radio.Group
                label="When Phil's build fails:"
                classNames={{ label: styles.groupLabel }}
                value={sync?.settings.onFailure.status ?? "keep"}
                onChange={(status) => changeSync((s) => ({ ...s, onFailure: { ...s.onFailure, status: status as "keep" | "previous" } }))}
              >
                <div className={styles.choices}>
                  <Radio value="keep" label="Keep as is" disabled={syncDisabled} />
                  <Radio value="previous" label="Return to previous status" disabled={syncDisabled} />
                </div>
              </Radio.Group>
              <div className={styles.choices}>
                <Checkbox
                  label='Add label "phil-failed"'
                  disabled={syncDisabled}
                  checked={sync?.settings.onFailure.label ?? true}
                  onChange={(e) => {
                    const label = e.currentTarget.checked;
                    changeSync((s) => ({ ...s, onFailure: { ...s.onFailure, label } }));
                  }}
                />
                <Checkbox
                  label="Comment with the reason"
                  disabled={syncDisabled}
                  checked={sync?.settings.onFailure.comment ?? true}
                  onChange={(e) => {
                    const comment = e.currentTarget.checked;
                    changeSync((s) => ({ ...s, onFailure: { ...s.onFailure, comment } }));
                  }}
                />
              </div>
            </div>
          </div>
        </Card>

        <Card title="Building" description="When Phil works, what it may change on its own, and what a build may spend.">
          {!archived && (
            <div className={styles.row}>
              <NativeSelect
                label="Status"
                description="paused projects start no new work"
                classNames={fieldClasses}
                data={[
                  { value: "active", label: "Active" },
                  { value: "paused", label: "Paused" },
                ]}
                value={values.status}
                onChange={(e) => set("status", e.currentTarget.value as "active" | "paused")}
              />
            </div>
          )}
          <div className={styles.row}>
            <div className={styles.pair}>
              <NativeSelect
                label="Changes from chat"
                classNames={fieldClasses}
                data={[
                  { value: "cautious", label: "Cautious: I tap to apply" },
                  { value: "trusted", label: "Trusted: Phil applies and tells me" },
                ]}
                value={values.actionMode}
                onChange={(e) => set("actionMode", e.currentTarget.value as "cautious" | "trusted")}
              />
              <TextInput
                label="Build budget per attempt (USD)"
                description={`default ${DEFAULT_BUILD_BUDGET}`}
                classNames={monoFieldClasses}
                type="number"
                min={0}
                step="any"
                value={values.buildBudget}
                onChange={(e) => set("buildBudget", e.currentTarget.value)}
              />
            </div>
            <p className={styles.help}>Phil stops and asks you when one build attempt would spend more.</p>
          </div>
          <div className={styles.row}>
            <fieldset className={styles.group}>
              <legend className={styles.legend}>Package registries</legend>
              <p className={styles.help}>Registries the build sandbox may install from.</p>
              <div className={styles.registries}>
                {REGISTRIES.map((registry) => (
                  <Checkbox
                    key={registry.id}
                    label={registry.label}
                    value={registry.id}
                    checked={values.registries.includes(registry.id)}
                    onChange={(e) => {
                      const on = e.currentTarget.checked;
                      set("registries", on ? [...values.registries, registry.id] : values.registries.filter((id) => id !== registry.id));
                    }}
                  />
                ))}
              </div>
            </fieldset>
          </div>
        </Card>

        <Card title="Models" description="A model for each step. Blank uses the default.">
          <div className={styles.row}>
            <div className={styles.models}>
              {STEPS.map((step) => (
                <TextInput
                  key={step}
                  label={`Model for ${step}`}
                  classNames={monoFieldClasses}
                  value={values.models[step]}
                  onChange={(e) => set("models", { ...values.models, [step]: e.currentTarget.value })}
                />
              ))}
            </div>
          </div>
        </Card>

        <div className={styles.saveBar}>
          {error && <FormAlert>{error}</FormAlert>}
          <span role="status" className={styles.saved}>
            {saved ? "Saved" : ""}
          </span>
          <Button variant="primary" type="submit" className={styles.save} disabled={busy} aria-busy={saving}>
            {saving ? "Saving…" : "Save project"}
          </Button>
        </div>
      </form>

      <Card title={archived ? "Archived" : "Archive"} description={archived ? "This project is archived: it's off Home and starts no new work." : "Take the project off Home and stop new work. Stop its items first."}>
        <div className={`${styles.row} ${styles.archiveRow}`}>
          {archived ? (
            <>
              <p className={styles.help}>Unarchiving leaves the project paused; resume it here afterwards.</p>
              <Button variant="outline" disabled={busy} aria-busy={archiving} onClick={() => void archive(false)}>
                {archiving ? "Unarchiving…" : "Unarchive project"}
              </Button>
            </>
          ) : (
            <>
              <p className={styles.help}>You can unarchive it here later; it's listed under Projects, Archived.</p>
              <Button variant="danger" disabled={busy} aria-busy={archiving} onClick={() => void archive(true)}>
                {archiving ? "Archiving…" : "Archive project"}
              </Button>
            </>
          )}
        </div>
        {archiveError && (
          <div className={styles.row}>
            <FormAlert>{archiveError}</FormAlert>
          </div>
        )}
      </Card>
    </div>
  );
}

/** One card of the Settings screen's card-and-row style: a title and a line of description, then its rows. */
function Card({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <section className={styles.card} aria-label={title}>
      <div className={styles.cardHead}>
        <h2 className={styles.cardTitle}>{title}</h2>
        <p className={styles.cardDescription}>{description}</p>
      </div>
      {children}
    </section>
  );
}
