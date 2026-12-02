import { Alert, Badge, Group, List, Table, Text } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type Item } from "../api";
import { TicketLink } from "../components/TicketLink";
import { attentionReason, formatCost, formatPath, formatTime } from "../format";

const POLL_MS = 10_000;

/** A project's items, refreshed every 10 seconds while the page is visible. */
export function Queue({ projectId }: { projectId: string }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api.listItems(projectId));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not load items");
    }
  }, [projectId]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer === undefined) timer = setInterval(() => void load(), POLL_MS);
    };
    const stop = () => {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void load();
        start();
      } else {
        stop();
      }
    };
    void load();
    if (document.visibilityState === "visible") start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [load]);

  if (error && !items) return <Alert color="red">{error}</Alert>;
  if (!items) return <Text c="dimmed">Loading…</Text>;
  if (items.length === 0) return <Text c="dimmed">No items yet.</Text>;

  return (
    <>
      {error && <Alert color="red">{error}</Alert>}
      <Table.ScrollContainer minWidth={760}>
        <Table verticalSpacing="xs">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Ticket</Table.Th>
              <Table.Th>Title</Table.Th>
              <Table.Th>State</Table.Th>
              <Table.Th>Path</Table.Th>
              <Table.Th>Open questions</Table.Th>
              <Table.Th>Cost</Table.Th>
              <Table.Th>Last activity</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {items.map((item) => (
              <Table.Tr key={item.id}>
                <Table.Td>
                  <TicketLink url={item.externalUrl} label={item.externalKey} />
                </Table.Td>
                <Table.Td>
                  <Link to={`/items/${item.id}`}>{item.title}</Link>
                </Table.Td>
                <Table.Td>
                  <Group gap={4} wrap="nowrap">
                    <Badge variant="light">{item.state}</Badge>
                    {item.needsAttention && (
                      <Badge color="red" variant="filled" title={attentionReason(item.needsAttention)}>
                        needs attention
                      </Badge>
                    )}
                  </Group>
                </Table.Td>
                <Table.Td>{formatPath(item.path)}</Table.Td>
                <Table.Td>
                  {item.state === "waiting" && item.openQuestions.length > 0 && (
                    <List size="sm" withPadding={false} listStyleType="disc">
                      {item.openQuestions.map((question, i) => (
                        <List.Item key={i}>{question}</List.Item>
                      ))}
                    </List>
                  )}
                </Table.Td>
                <Table.Td>{formatCost(item.costUsd)}</Table.Td>
                <Table.Td>{formatTime(item.updatedAt)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </>
  );
}
