import { Alert, Button, Checkbox, Fieldset, Group, Input, NativeSelect, Radio, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import { useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router";
import { api, STEPS, type Project, type ProjectInput, type Registry, type SourceKind, type Step, type TicketStatus, type TicketSyncSettings } from "../api";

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
};

const DEFAULT_BUILD_BUDGET = 5;
// In the order the form lists them, which is also the order they are saved in.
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
const blank: Values = {
  name: "",
  sourceKind: "github",
  sourceRef: "",
  sourceParentRef: "",
  repo: "",
  status: "active",
  specMd: "",
  contextMd: "",
  policyMd: "",
  models: emptyModels(),
  actionMode: "cautious",
  buildBudget: String(DEFAULT_BUILD_BUDGET),
  registries: [],
};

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
  };
}

/** The Ticket sync section's state: the mapping in use, and whether it was changed on this page. */
type SyncState = { settings: TicketSyncSettings; dirty: boolean };

function toInput(values: Values, existing: Project | null, sync: SyncState | null): ProjectInput {
  const models: Partial<Record<Step, string>> = {};
  for (const step of STEPS) if (values.models[step].trim()) models[step] = values.models[step].trim();
  // settings replaces the whole object on the server: keep the parts this form does not edit.
  const { models: _old, actionMode: _oldMode, buildBudgetUsd: _oldBudget, registries: _oldRegistries, ticketSync: oldSync, ...rest } = existing?.settings ?? {};
  // Like the budget, the default mapping is stored as the key being absent, unless the project already saved one
  // or it was changed here. When the statuses could not be loaded the saved mapping is passed on as it was.
  const ticketSync = sync ? (oldSync !== undefined || sync.dirty ? sync.settings : undefined) : oldSync;
  // The default budget is stored as the key being absent, unless the project already had one set. The server
  // checks the amount; the form only passes on what was typed (an empty or non-numeric box is NaN and is dropped).
  const budget = values.buildBudget.trim() === "" ? Number.NaN : Number(values.buildBudget);
  const keepBudget = existing?.settings.buildBudgetUsd !== undefined || budget !== DEFAULT_BUILD_BUDGET;
  // Cautious is the default, so it is stored as the key being absent.
  const settings = {
    ...rest,
    ...(Object.keys(models).length > 0 ? { models } : {}),
    ...(values.actionMode === "trusted" ? { actionMode: "trusted" as const } : {}),
    ...(keepBudget && Number.isFinite(budget) ? { buildBudgetUsd: budget } : {}),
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
    status: values.status,
    specMd: values.specMd,
    contextMd: values.contextMd,
    policyMd: values.policyMd,
    settings,
  };
}

/** Adds a project, or edits the one in the route (/projects/:id/edit). The server's messages are shown as they come. */
export function ProjectForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [values, setValues] = useState<Values>(blank);
  const [existing, setExisting] = useState<Project | null>(null);
  const [loading, setLoading] = useState(Boolean(id));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [statuses, setStatuses] = useState<TicketStatus[]>([]);
  const [sync, setSync] = useState<SyncState | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  // The ticket statuses come from the ticket system, so they load apart from the project and may fail alone.
  useEffect(() => {
    if (!id) return;
    let live = true;
    api.getTicketSync(id).then(
      (result) => {
        if (!live) return;
        setStatuses(result.statuses);
        setSync({ settings: result.settings, dirty: false });
      },
      (err) => {
        if (!live) return;
        setSyncError(err instanceof Error ? err.message : "unknown error");
      },
    );
    return () => {
      live = false;
    };
  }, [id]);

  useEffect(() => {
    if (!id) return;
    let live = true;
    api.listProjects().then(
      (projects) => {
        if (!live) return;
        const found = projects.find((p) => p.id === id) ?? null;
        if (found) {
          setExisting(found);
          setValues(fromProject(found));
        } else {
          setError("project not found");
        }
        setLoading(false);
      },
      (err) => {
        if (!live) return;
        setError(err instanceof Error ? err.message : "could not load the project");
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
  }, [id]);

  const set = <K extends keyof Values>(key: K, value: Values[K]) => setValues((v) => ({ ...v, [key]: value }));

  const changeSync = (change: (s: TicketSyncSettings) => TicketSyncSettings) =>
    setSync((s) => (s ? { settings: change(s.settings), dirty: true } : s));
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
    // The server checks the upper limit; an empty or non-positive budget is caught here rather than quietly dropped.
    if (!(Number(values.buildBudget) > 0) || values.buildBudget.trim() === "") {
      setError("Enter a build budget above $0.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const input = toInput(values, existing, sync);
      if (id) {
        await api.updateProject(id, input);
        navigate(`/projects/${id}`);
      } else {
        // A new project sends the parent only when there is one.
        const { sourceParentRef, ...rest } = input;
        const project = await api.createProject(sourceParentRef ? { ...rest, sourceParentRef } : rest);
        navigate(`/projects/${project.id}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not save the project");
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <Text c="dimmed">Loading…</Text>;

  return (
    <form onSubmit={submit} noValidate>
      <Stack>
        <Title order={2}>{id ? "Edit project" : "New project"}</Title>
        {error && (
          <Alert color="red" role="alert">
            {error}
          </Alert>
        )}
        <TextInput label="Name" value={values.name} onChange={(e) => set("name", e.currentTarget.value)} />
        <NativeSelect
          label="Source kind"
          data={[
            { value: "github", label: "GitHub issues" },
            { value: "linear", label: "Linear" },
          ]}
          value={values.sourceKind}
          onChange={(e) => set("sourceKind", e.currentTarget.value as SourceKind)}
        />
        <TextInput
          label="Source ref"
          description={values.sourceKind === "github" ? "owner/repo whose issues Phil watches" : "Linear team or project UUID"}
          value={values.sourceRef}
          onChange={(e) => set("sourceRef", e.currentTarget.value)}
        />
        {values.sourceKind === "linear" && (
          <TextInput
            label="Linear parent ref (team)"
            description="The team UUID, when the source ref is a Linear project"
            value={values.sourceParentRef}
            onChange={(e) => set("sourceParentRef", e.currentTarget.value)}
          />
        )}
        <TextInput label="Repo" description="owner/repo where the code lives" value={values.repo} onChange={(e) => set("repo", e.currentTarget.value)} />
        <NativeSelect
          label="Status"
          data={[
            { value: "active", label: "active" },
            { value: "paused", label: "paused" },
          ]}
          value={values.status}
          onChange={(e) => set("status", e.currentTarget.value as "active" | "paused")}
        />
        <Textarea label="Spec" rows={6} resize="vertical" value={values.specMd} onChange={(e) => set("specMd", e.currentTarget.value)} />
        <Textarea label="Context" rows={6} resize="vertical" value={values.contextMd} onChange={(e) => set("contextMd", e.currentTarget.value)} />
        <Textarea label="Policy" rows={6} resize="vertical" value={values.policyMd} onChange={(e) => set("policyMd", e.currentTarget.value)} />
        <NativeSelect
          label="Changes from chat"
          data={[
            { value: "cautious", label: "Cautious: I tap to apply" },
            { value: "trusted", label: "Trusted: Phil applies and tells me" },
          ]}
          value={values.actionMode}
          onChange={(e) => set("actionMode", e.currentTarget.value as "cautious" | "trusted")}
        />
        <TextInput
          label="Build budget per attempt (USD)"
          description={`Phil stops and asks you when one build attempt would spend more. Default ${DEFAULT_BUILD_BUDGET}.`}
          type="number"
          min={0}
          step="any"
          value={values.buildBudget}
          onChange={(e) => set("buildBudget", e.currentTarget.value)}
        />
        <Input.Wrapper label="Package registries" description="Registries the build sandbox may install from. Hold Ctrl or Cmd to pick several." id="registries">
          <Input
            component="select"
            id="registries"
            multiple
            value={values.registries}
            onChange={(e: ChangeEvent<HTMLSelectElement>) =>
              set(
                "registries",
                [...e.currentTarget.selectedOptions].map((o) => o.value as Registry),
              )
            }
          >
            {REGISTRIES.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </Input>
        </Input.Wrapper>
        {id && (
          <Fieldset legend={`Ticket sync — ${existing?.name ?? ""} (${existing?.sourceKind === "github" ? `GitHub: ${existing.repo}` : "Linear"})`}>
            <Stack gap="xs">
              {syncError && (
                <Alert color="yellow" role="alert">
                  Couldn't load the ticket statuses: {syncError}. Ticket sync can't be changed now; the rest of the form still saves.
                </Alert>
              )}
              {syncControls.map(({ key, label }) => (
                <NativeSelect
                  key={key}
                  label={label}
                  data={statusOptions(sync?.settings[key] ?? null)}
                  disabled={syncDisabled}
                  value={sync?.settings[key] ?? ""}
                  onChange={(e) => {
                    const value = e.currentTarget.value || null;
                    changeSync((s) => ({ ...s, [key]: value }));
                  }}
                />
              ))}
              <Radio.Group
                label="When Phil's build fails:"
                value={sync?.settings.onFailure.status ?? "keep"}
                onChange={(status) => changeSync((s) => ({ ...s, onFailure: { ...s.onFailure, status: status as "keep" | "previous" } }))}
              >
                <Stack gap={4} mt={4}>
                  <Radio value="keep" label="Keep as is" disabled={syncDisabled} />
                  <Radio value="previous" label="Return to previous status" disabled={syncDisabled} />
                </Stack>
              </Radio.Group>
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
            </Stack>
          </Fieldset>
        )}
        <Fieldset legend="Model overrides (blank uses the default)">
          <Stack gap="xs">
            {STEPS.map((step) => (
              <TextInput
                key={step}
                label={`Model for ${step}`}
                value={values.models[step]}
                onChange={(e) => set("models", { ...values.models, [step]: e.currentTarget.value })}
              />
            ))}
          </Stack>
        </Fieldset>
        <Group>
          <Button type="submit" loading={saving}>
            {id ? "Save project" : "Create project"}
          </Button>
          <Button variant="default" onClick={() => navigate(id ? `/projects/${id}` : "/")}>
            Cancel
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
