import { Alert, Anchor, Badge, Group, List, Stack, Table, Text, Title } from "@mantine/core";
import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router";
import { api, type Item, type ItemEvent, type ModelCall } from "../api";
import { TicketLink } from "../components/TicketLink";
import { attentionReason, formatCost, formatPath, formatTime } from "../format";

type Detail = { item: Item; events: ItemEvent[]; modelCalls: ModelCall[] };

function perStep(calls: ModelCall[]) {
  const steps = new Map<string, { step: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }>();
  for (const call of calls) {
    const row = steps.get(call.step) ?? { step: call.step, calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    row.calls += 1;
    row.inputTokens += call.inputTokens;
    row.outputTokens += call.outputTokens;
    row.costUsd += call.costUsd;
    steps.set(call.step, row);
  }
  return [...steps.values()];
}

export function ItemDetail() {
  const { id = "" } = useParams();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.getItem(id).then(
      (d) => live && setDetail(d),
      (err) => live && setError(err instanceof Error ? err.message : "could not load the item"),
    );
    return () => {
      live = false;
    };
  }, [id]);

  const steps = useMemo(() => perStep(detail?.modelCalls ?? []), [detail]);

  if (error) return <Alert color="red">{error}</Alert>;
  if (!detail) return <Text c="dimmed">Loading…</Text>;
  const { item, events } = detail;

  return (
    <Stack>
      <Anchor component={Link} to={`/projects/${item.projectId}`} size="sm">
        Back to the queue
      </Anchor>
      <Group>
        <Title order={2}>{item.title}</Title>
        <TicketLink url={item.externalUrl} label={item.externalKey} />
        <Badge variant="light">{item.state}</Badge>
        {item.needsAttention && (
          <Badge color="red" variant="filled">
            needs attention
          </Badge>
        )}
      </Group>
      {item.needsAttention && (
        <Alert color="red" role="alert">
          {attentionReason(item.needsAttention)}
        </Alert>
      )}
      <Text>
        Path: {formatPath(item.path)} · Cost: {formatCost(item.costUsd)} · Last activity: {formatTime(item.updatedAt)}
      </Text>
      {item.pathReasons.length > 0 && (
        <>
          <Title order={4}>Path reasons</Title>
          <List>
            {item.pathReasons.map((reason, i) => (
              <List.Item key={i}>{reason}</List.Item>
            ))}
          </List>
        </>
      )}
      {item.openQuestions.length > 0 && (
        <>
          <Title order={4}>Open questions</Title>
          <List>
            {item.openQuestions.map((question, i) => (
              <List.Item key={i}>{question}</List.Item>
            ))}
          </List>
        </>
      )}
      <Title order={4}>Cost by step</Title>
      {steps.length === 0 ? (
        <Text c="dimmed">No model calls yet.</Text>
      ) : (
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Step</Table.Th>
              <Table.Th>Calls</Table.Th>
              <Table.Th>Input tokens</Table.Th>
              <Table.Th>Output tokens</Table.Th>
              <Table.Th>Cost</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {steps.map((row) => (
              <Table.Tr key={row.step}>
                <Table.Td>{row.step}</Table.Td>
                <Table.Td>{row.calls}</Table.Td>
                <Table.Td>{row.inputTokens}</Table.Td>
                <Table.Td>{row.outputTokens}</Table.Td>
                <Table.Td>{formatCost(row.costUsd)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      <Title order={4}>Events</Title>
      <List aria-label="Events" listStyleType="none" spacing="xs" withPadding={false}>
        {events.map((event) => (
          <List.Item key={event.id}>
            <Text span fw={600}>
              {event.kind}
            </Text>{" "}
            <Text span c="dimmed" size="sm">
              {formatTime(event.at)}
            </Text>
            <Text size="sm" ff="monospace" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
              {JSON.stringify(event.detail)}
            </Text>
          </List.Item>
        ))}
      </List>
    </Stack>
  );
}
