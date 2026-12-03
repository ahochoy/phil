import { Alert, Button, Fieldset, Group, NativeSelect, Stack, Text, Textarea, TextInput, Title } from "@mantine/core";
import { useEffect, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router";
import { api, STEPS, type Project, type ProjectInput, type SourceKind, type Step } from "../api";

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
};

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
  };
}

function toInput(values: Values, existing: Project | null): ProjectInput {
  const models: Partial<Record<Step, string>> = {};
  for (const step of STEPS) if (values.models[step].trim()) models[step] = values.models[step].trim();
  // settings replaces the whole object on the server: keep the parts this form does not edit.
  const { models: _old, actionMode: _oldMode, ...rest } = existing?.settings ?? {};
  // Cautious is the default, so it is stored as the key being absent.
  const settings = {
    ...rest,
    ...(Object.keys(models).length > 0 ? { models } : {}),
    ...(values.actionMode === "trusted" ? { actionMode: "trusted" as const } : {}),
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

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const input = toInput(values, existing);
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
