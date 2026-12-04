import { Alert, Badge, Group, List, Table, Text } from "@mantine/core";
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { api, type QueueItem, type RunSummary } from "../api";
import { TicketLink } from "../components/TicketLink";
import { attentionReason, formatCost, formatDuration, formatPath, formatTime, STAGE_LABEL } from "../format";
import { usePolling } from "../usePolling";

const POLL_MS = 10_000;

const OUTCOME: Partial<Record<RunSummary["status"], string>> = { pr_open: "PR opened", failed: "Failed", stopped: "Stopped", held: "Held" };

/** The run's line under the state: where it is and for how long, or how it ended. Durations are as of `now`. */
function RunLine({ run, now }: { run: RunSummary; now: number }) {
  if (run.status === "queued") return <Text size="xs" c="dimmed">Queued</Text>;
  const word = OUTCOME[run.status];
  if (word) {
    // A finished run says how it ended; the PR's own line is enough for an opened PR.
    const outcome = run.status === "pr_open" ? word : run.outcome || word;
    const took =
      run.startedAt === null || run.endedAt === null ? "" : ` · took ${formatDuration(run.endedAt - run.startedAt)} · ${formatCost(run.spentUsd)}`;
    return <Text size="xs" c="dimmed">{`${outcome}${took}`}</Text>;
  }
  if (run.startedAt === null) return null;
  const active = formatDuration(now - (run.lastActivityAt ?? run.startedAt));
  return <Text size="xs" c="dimmed">{`${STAGE_LABEL[run.stage]} · ${formatDuration(now - run.startedAt)} · active ${active} ago`}</Text>;
}

/** A project's items, refreshed every 10 seconds while the page is visible. */
export function Queue({ projectId }: { projectId: string }) {
  const [items, setItems] = useState<QueueItem[] | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const loaded = await api.listItems(projectId);
      setNow(Date.now());
      setItems(loaded);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "could not load items");
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);
  usePolling(() => void load(), POLL_MS, true);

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
                    {item.syncState === "failed" && (
                      <Badge color="red" variant="filled">
                        Ticket sync failed
                      </Badge>
                    )}
                    {item.syncState === "retrying" && (
                      <Badge color="yellow" variant="filled">
                        Ticket sync retrying
                      </Badge>
                    )}
                    {item.run?.needsYou && (
                      <Badge color="yellow" variant="filled">
                        Needs you
                      </Badge>
                    )}
                    {item.run?.stuck && !item.run.needsYou && (
                      <Badge color="red" variant="filled">
                        Stuck?
                      </Badge>
                    )}
                  </Group>
                  {item.run && <RunLine run={item.run} now={now} />}
                  {item.budgetReason && (
                    <Text size="xs" c="dimmed">
                      {item.budgetReason}
                    </Text>
                  )}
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
