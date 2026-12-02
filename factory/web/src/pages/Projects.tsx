import { Alert, Anchor, Badge, Button, Group, Table, Text, Title } from "@mantine/core";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type Project } from "../api";

export function Projects() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.listProjects().then(
      (list) => live && setProjects(list),
      (err) => live && setError(err instanceof Error ? err.message : "could not load projects"),
    );
    return () => {
      live = false;
    };
  }, []);

  return (
    <>
      <Group justify="space-between" mb="md">
        <Title order={2}>Projects</Title>
        <Button component={Link} to="/projects/new">
          New project
        </Button>
      </Group>
      {error && <Alert color="red">{error}</Alert>}
      {!projects && !error && <Text c="dimmed">Loading…</Text>}
      {projects && projects.length === 0 && <Text c="dimmed">No projects yet.</Text>}
      {projects && projects.length > 0 && (
        <Table.ScrollContainer minWidth={560}>
          <Table verticalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Name</Table.Th>
                <Table.Th>Source</Table.Th>
                <Table.Th>Repo</Table.Th>
                <Table.Th>Status</Table.Th>
                <Table.Th />
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {projects.map((project) => (
                <Table.Tr key={project.id}>
                  <Table.Td>
                    <Anchor component={Link} to={`/projects/${project.id}`}>
                      {project.name}
                    </Anchor>
                  </Table.Td>
                  <Table.Td>
                    {project.sourceKind}: {project.sourceRef}
                  </Table.Td>
                  <Table.Td>{project.repo}</Table.Td>
                  <Table.Td>
                    <Badge color={project.status === "active" ? "green" : "gray"} variant="light">
                      {project.status}
                    </Badge>
                  </Table.Td>
                  <Table.Td>
                    <Anchor component={Link} to={`/projects/${project.id}/edit`} size="sm">
                      Edit
                    </Anchor>
                  </Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
    </>
  );
}
