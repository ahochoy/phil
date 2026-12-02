import { Alert, Anchor, Badge, Button, Group, Stack, Text, Title } from "@mantine/core";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import { api, type Project } from "../api";
import { ChatPanel } from "../components/ChatPanel";
import { Queue } from "./Queue";

/** One project: its queue and the chat panel. Pausing and resuming is a status change. */
export function ProjectPage() {
  const { id = "" } = useParams();
  const [project, setProject] = useState<Project | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    api.listProjects().then(
      (list) => {
        if (!live) return;
        const found = list.find((p) => p.id === id);
        if (found) setProject(found);
        else setError("project not found");
      },
      (err) => live && setError(err instanceof Error ? err.message : "could not load the project"),
    );
    return () => {
      live = false;
    };
  }, [id]);

  async function toggle() {
    if (!project) return;
    setSaving(true);
    setError(null);
    try {
      setProject(await api.updateProject(id, { status: project.status === "active" ? "paused" : "active" }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not change the status");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Stack>
      <Anchor component={Link} to="/" size="sm">
        All projects
      </Anchor>
      {error && <Alert color="red">{error}</Alert>}
      {project && (
        <Group justify="space-between">
          <Group>
            <Title order={2}>{project.name}</Title>
            <Badge color={project.status === "active" ? "green" : "gray"} variant="light">
              {project.status}
            </Badge>
            <Text c="dimmed" size="sm">
              {project.repo}
            </Text>
          </Group>
          <Group>
            <Button variant="default" loading={saving} onClick={toggle}>
              {project.status === "active" ? "Pause" : "Resume"}
            </Button>
            <Button component={Link} to={`/projects/${id}/edit`} variant="default">
              Edit
            </Button>
          </Group>
        </Group>
      )}
      <Title order={3}>Queue</Title>
      <Queue projectId={id} />
      <ChatPanel projectId={id} />
    </Stack>
  );
}
