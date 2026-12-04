import { Alert, Anchor, Badge, Button, Group, List, Stack, Table, Text, Textarea, TextInput, Title, VisuallyHidden } from "@mantine/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router";
import {
  api,
  ApiError,
  type BuildVerb,
  type Item,
  type ItemDetailResponse,
  type ItemEvent,
  type ModelCall,
  type PastRun,
  type Run,
  type RunEvent,
  WORKING_STATES,
} from "../api";
import { StopWorkDialog } from "../components/StopWorkDialog";
import { TicketLink } from "../components/TicketLink";
import { attentionReason, formatClock, formatCost, formatDuration, formatPath, formatTime, formatUsd, isActiveRun, isLiveRun, STUCK_AFTER_MS } from "../format";
import { usePolling } from "../usePolling";

const POLL_MS = 2_000;
// A held run waits for the project to resume, which needs no quick polling.
const HELD_POLL_MS = 10_000;
/** The most feed lines kept in the page; older ones scroll out of memory. */
const MAX_FEED_LINES = 2_000;

type Detail = Omit<ItemDetailResponse, "feed">;
/** The places a steering call can fail, each showing its error beside its own controls. */
type Area = "answer" | "budget" | "nudge" | "sync" | "control";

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

/** New lines join the feed by id, so a poll that overlaps what is already held adds nothing twice. */
function mergeFeed(held: RunEvent[], incoming: RunEvent[]): RunEvent[] {
  const ids = new Set(held.map((e) => e.id));
  const fresh = incoming.filter((e) => !ids.has(e.id));
  return fresh.length === 0 ? held : [...held, ...fresh].sort((a, b) => a.id - b.id);
}

const STAGES = ["Triage", "Ready", "Plan", "Build", "Review", "PR"] as const;
const RUN_STAGE_INDEX = { setup: 1, plan: 2, build: 3, review: 4, pr: 5 } as const;

/** How far along the item is: stages before `done` are finished, `current` is the one it is in, `ended` the one a failed or stopped run ended in. */
function progress(item: Item, run: Run | null): { done: number; current: number | null; ended?: { at: number; word: "failed" | "stopped" } } {
  // Queued again for another attempt: back at Ready, whatever the last attempt reached.
  if (item.state === "ready" && item.buildQueuedAt !== null) return { done: 1, current: 1 };
  if (run) {
    if (run.status === "pr_open") return { done: STAGES.length, current: null };
    const at = RUN_STAGE_INDEX[run.stage];
    if (run.status === "failed" || run.status === "stopped") return { done: at, current: null, ended: { at, word: run.status } };
    return { done: at, current: at };
  }
  switch (item.state) {
    case "triaging":
    case "checking":
    case "waiting":
      return { done: 0, current: 0 };
    case "dropped":
      return { done: 1, current: null };
    case "pr_open":
      return { done: STAGES.length, current: null };
    default:
      return { done: 1, current: 1 };
  }
}

function StagePills({ item, run }: { item: Item; run: Run | null }) {
  const { done, current, ended } = progress(item, run);
  return (
    <Group component="ul" aria-label="Stages" gap={6} style={{ listStyle: "none", padding: 0, margin: 0 }}>
      {STAGES.map((name, i) => (
        <li key={name} aria-current={i === current ? "step" : undefined}>
          {ended?.at === i ? (
            <Badge variant="filled" color="red">
              {`✕ ${name}`}
              <VisuallyHidden>{ended.word}</VisuallyHidden>
            </Badge>
          ) : (
            <Badge variant={i === current ? "filled" : "light"} color={i < done ? "green" : i === current ? "blue" : "gray"}>
              {i < done ? `✓ ${name}` : name}
            </Badge>
          )}
        </li>
      ))}
    </Group>
  );
}

/**
 * The text of the item's budget wait, when that is still true: `budget_wait` is its latest event and it
 * hasn't started (no event is appended when a build starts, so a wait can stay the latest on a building item).
 */
function budgetWaitText(item: Item, run: Run | null, events: ItemEvent[]): string | null {
  const latest = events.at(-1);
  if (latest?.kind !== "budget_wait") return null;
  const waitingToStart = item.state === "ready" || item.state === "checking" || item.state === "waiting" || run?.status === "queued";
  if (!waitingToStart) return null;
  return typeof latest.detail.text === "string" ? latest.detail.text : null;
}

function statusLine(run: Run, now: number): string {
  if (run.status === "needs_you" && run.questionKind === "factory_budget") return "Paused for the factory budget";
  switch (run.status) {
    case "queued":
      return "Queued";
    case "held":
      return "Held while the project is paused";
    case "running":
    case "needs_you": {
      if (run.startedAt === null) return "Starting";
      const lead = run.status === "running" ? "Running" : "Waiting for you, running";
      return `${lead} ${formatDuration(now - run.startedAt)} · last activity ${formatDuration(now - (run.lastActivityAt ?? run.startedAt))} ago`;
    }
    default:
      return run.startedAt !== null && run.endedAt !== null
        ? `Finished in ${formatDuration(run.endedAt - run.startedAt)} · ${formatCost(run.spentUsd)}`
        : `Finished · ${formatCost(run.spentUsd)}`;
  }
}

function PastAttempts({ runs }: { runs: PastRun[] }) {
  return (
    <>
      <Title order={4}>Earlier attempts</Title>
      <List aria-label="Earlier attempts" size="sm" listStyleType="none" withPadding={false} spacing={2}>
        {runs.map((past) => (
          <List.Item key={past.id}>
            {[
              `Attempt ${past.attempt}`,
              past.status,
              past.outcome,
              formatCost(past.spentUsd),
              past.startedAt !== null && past.endedAt !== null ? formatDuration(past.endedAt - past.startedAt) : null,
            ]
              .filter((part) => part !== null && part !== "")
              .join(" · ")}
          </List.Item>
        ))}
      </List>
    </>
  );
}

export function ItemDetail() {
  const { id = "" } = useParams();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [feed, setFeed] = useState<RunEvent[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<Area, string>>>({});
  const [busy, setBusy] = useState<Area | null>(null);
  const [answer, setAnswer] = useState("");
  const [budget, setBudget] = useState("");
  const [nudge, setNudge] = useState("");
  const [retryNote, setRetryNote] = useState("");
  const [stopOpen, setStopOpen] = useState(false);

  // What the feed holds, and for which run: a poll asks only for lines past the last one held.
  const [trimmed, setTrimmed] = useState(false);
  const held = useRef<{ runId: string | null; lines: RunEvent[]; trimmed: boolean }>({ runId: null, lines: [], trimmed: false });
  // `epoch` changes with the item (and on leaving the page): answers to older requests are dropped. Within one
  // item, a slower, older answer never replaces a newer one that already arrived.
  const epoch = useRef(0);
  const started = useRef(0);
  const applied = useRef(0);
  const inFlight = useRef(0);
  const loaded = useRef(false);
  const feedBox = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  const load = useCallback(async () => {
    const mine = epoch.current;
    const request = ++started.current;
    inFlight.current++;
    try {
      const { feed: incoming, ...rest } = await api.getItem(id, held.current.lines.at(-1)?.id);
      if (mine !== epoch.current || request < applied.current) return;
      applied.current = request;
      // A new attempt starts a new feed.
      const sameRun = rest.run?.id === held.current.runId;
      let lines = sameRun ? mergeFeed(held.current.lines, incoming) : incoming;
      const wasTrimmed = sameRun && held.current.trimmed;
      const over = lines.length > MAX_FEED_LINES;
      if (over) lines = lines.slice(-MAX_FEED_LINES);
      held.current = { runId: rest.run?.id ?? null, lines, trimmed: wasTrimmed || over };
      loaded.current = true;
      setNow(Date.now());
      setDetail(rest);
      setFeed(lines);
      setTrimmed(held.current.trimmed);
      setError(null);
      setRefreshFailed(false);
    } catch (err) {
      // A failure of a request already overtaken by a newer answer says nothing about the server now.
      if (mine !== epoch.current || request < applied.current) return;
      // A page that never loaded says why; one that did keeps what it shows and tries again.
      if (loaded.current) setRefreshFailed(true);
      else setError(err instanceof Error ? err.message : "could not load the item");
    } finally {
      if (mine === epoch.current) inFlight.current--;
    }
  }, [id]);

  // A different item starts from nothing.
  useEffect(() => {
    held.current = { runId: null, lines: [], trimmed: false };
    loaded.current = false;
    pinned.current = true;
    started.current = 0;
    applied.current = 0;
    inFlight.current = 0;
    setDetail(null);
    setFeed([]);
    setTrimmed(false);
    setError(null);
    setErrors({});
    return () => {
      epoch.current++;
    };
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);

  const run = detail?.run ?? null;
  const isHeld = run?.status === "held";
  const polling =
    detail !== null && ((run !== null && (isActiveRun(run.status) || isHeld)) || (detail.item.state === "ready" && detail.item.buildQueuedAt !== null));
  // A tick waits for a request still on its way, so a slow server is not asked again before it has answered.
  usePolling(
    () => {
      if (inFlight.current === 0) void load();
    },
    isHeld ? HELD_POLL_MS : POLL_MS,
    polling,
  );

  // Keep the newest line in view, but only for someone who was already looking at the bottom.
  useLayoutEffect(() => {
    const box = feedBox.current;
    if (box && pinned.current) box.scrollTop = box.scrollHeight;
  }, [feed]);

  const steps = useMemo(() => perStep(detail?.modelCalls ?? []), [detail]);

  /** Sends a verb. On success the page reloads; on failure the server's message shows beside `area` and inputs keep their text. */
  async function steer(area: Area, verb: BuildVerb, body?: Record<string, unknown>): Promise<boolean> {
    setBusy(area);
    setErrors((e) => ({ ...e, [area]: undefined }));
    try {
      await api.steer(id, verb, body);
    } catch (err) {
      setErrors((e) => ({ ...e, [area]: err instanceof ApiError ? err.message : "Couldn't reach the server. Try again." }));
      return false;
    } finally {
      setBusy(null);
    }
    await load();
    return true;
  }

  function raiseBudget(current: Run) {
    const usd = Number(budget);
    if (budget.trim() === "" || !Number.isFinite(usd) || usd <= current.spentUsd) {
      setErrors((e) => ({ ...e, budget: `Enter an amount above the ${formatUsd(current.spentUsd)} spent so far.` }));
      return;
    }
    void steer("budget", "budget", { usd }).then((ok) => ok && setBudget(""));
  }

  if (error) return <Alert color="red">{error}</Alert>;
  if (!detail) return <Text c="dimmed">Loading…</Text>;
  const { item, events, runs, sync } = detail;

  const active = run !== null && isActiveRun(run.status);
  // Held while the project is paused: not going, but not ended either, so it can still be stopped or steered.
  const live = run !== null && isLiveRun(run.status);
  const quietFor = run !== null && run.status === "running" ? now - (run.lastActivityAt ?? run.startedAt ?? now) : 0;
  const stuck = run !== null && run.status === "running" && quietFor > STUCK_AFTER_MS;
  const askingBudget = run?.status === "needs_you" && run.questionKind === "budget";
  // Paused on the factory-wide budget: the fix is in Settings, so there is nothing to answer or raise here.
  const factoryPaused = run?.status === "needs_you" && run.questionKind === "factory_budget";
  const waitText = budgetWaitText(item, run, events);
  const bannerHasStop = stuck || askingBudget || factoryPaused;
  const canStart = item.state === "ready" && item.buildQueuedAt === null && !live;
  // What the server will take (retryBuild): a failed or stopped item, one paused on its budget, or an item
  // whose PR the server checks was closed unmerged. A ready item is already queued; a dropped one is done.
  const prOpen = item.state === "pr_open";
  const canRetry = run !== null && (item.state === "failed" || item.state === "stopped" || prOpen || (run.status === "needs_you" && run.questionKind === "budget"));
  // A run that never started has no agent to take a nudge yet.
  const nudgeable = live && run.startedAt !== null;
  // Any item Phil is working on can be stopped, whether or not a build is running.
  const canStop = WORKING_STATES.includes(item.state);
  const stopButton = (
    <Button color="red" variant="light" onClick={() => setStopOpen(true)}>
      Stop
    </Button>
  );
  const prHref = run?.prUrl?.startsWith("https://github.com/") ? run.prUrl : null;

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
        {sync.state === "failed" && (
          <Badge color="red" variant="filled">
            Ticket sync failed
          </Badge>
        )}
        {sync.state === "retrying" && (
          <Badge color="yellow" variant="filled">
            Ticket sync retrying
          </Badge>
        )}
      </Group>
      {item.needsAttention && (
        <Alert color="red" role="alert">
          {attentionReason(item.needsAttention)}
        </Alert>
      )}
      {sync.state === "failed" && (
        <Stack gap="xs">
          <List size="sm" listStyleType="none" withPadding={false} spacing={2} aria-label="Failed ticket updates">
            {sync.failed.map((update) => (
              <List.Item key={update.id}>{`${update.kind.replaceAll("_", " ")}: ${update.lastError ?? "no error recorded"}`}</List.Item>
            ))}
          </List>
          <Group>
            <Button variant="light" loading={busy === "sync"} onClick={() => void steer("sync", "sync")}>
              Retry sync
            </Button>
          </Group>
          {errors.sync && (
            <Text c="red" size="sm" role="alert">
              {errors.sync}
            </Text>
          )}
        </Stack>
      )}

      <StagePills item={item} run={run} />
      {run && <Text>{statusLine(run, now)}</Text>}
      {run && !active && run.outcome && <Text c={run.status === "failed" ? "red" : undefined}>{run.outcome}</Text>}
      {refreshFailed && (
        <Text size="sm" c="dimmed" role="status">
          Could not refresh. Trying again.
        </Text>
      )}

      {waitText && (
        <Text c="dimmed" role="status">
          {waitText}
        </Text>
      )}
      {factoryPaused && run && (
        <Alert color="orange" title="Paused" role="status">
          <Stack gap="xs">
            <Text style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{run.question}</Text>
            <Group>
              <Anchor component={Link} to="/settings/budget" size="sm">
                Settings
              </Anchor>
              {stopButton}
            </Group>
          </Stack>
        </Alert>
      )}
      {run?.status === "needs_you" && !factoryPaused && (
        <Alert color="yellow" title="Needs you" role="status">
          <Stack gap="xs">
            <Text style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{run.question}</Text>
            {askingBudget ? (
              <>
                <TextInput
                  label="New budget (USD)"
                  inputMode="decimal"
                  value={budget}
                  onChange={(e) => setBudget(e.currentTarget.value)}
                  error={errors.budget}
                />
                <Group>
                  <Button loading={busy === "budget"} onClick={() => raiseBudget(run)}>
                    Raise budget
                  </Button>
                  {stopButton}
                </Group>
              </>
            ) : (
              <>
                <Textarea label="Your answer" rows={3} resize="vertical" value={answer} onChange={(e) => setAnswer(e.currentTarget.value)} />
                <Group>
                  <Button
                    loading={busy === "answer"}
                    disabled={answer.trim() === ""}
                    onClick={() => void steer("answer", "answer", { text: answer }).then((ok) => ok && setAnswer(""))}
                  >
                    Answer
                  </Button>
                </Group>
              </>
            )}
            {errors.answer && (
              <Text c="red" size="sm" role="alert">
                {errors.answer}
              </Text>
            )}
          </Stack>
        </Alert>
      )}
      {stuck && run && (
        <Alert color="red" title="Stuck?" role="status">
          <Group>
            <Text>{`No activity for ${formatDuration(quietFor)}.`}</Text>
            {stopButton}
          </Group>
        </Alert>
      )}

      {run && (
        <>
          <Title order={4}>Feed</Title>
          {feed.length === 0 ? (
            <Text c="dimmed">No activity yet.</Text>
          ) : (
            <div
              ref={feedBox}
              onScroll={(e) => {
                const box = e.currentTarget;
                pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
              }}
              style={{ maxHeight: 360, overflowY: "auto" }}
            >
              {trimmed && (
                <Text size="xs" c="dimmed">
                  Older lines hidden
                </Text>
              )}
              <List aria-label="Feed" listStyleType="none" spacing={2} withPadding={false}>
                {feed.map((line) => (
                  <List.Item key={line.id}>
                    <Text span c="dimmed" size="xs" ff="monospace">
                      {formatClock(line.at)}
                    </Text>{" "}
                    <Text span size="sm" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                      {line.text}
                    </Text>
                  </List.Item>
                ))}
              </List>
            </div>
          )}
        </>
      )}

      {nudgeable && !factoryPaused && (
        <Stack gap="xs">
          <Textarea label="Nudge" rows={3} resize="vertical" value={nudge} onChange={(e) => setNudge(e.currentTarget.value)} error={errors.nudge} />
          <Group>
            <Button
              variant="default"
              loading={busy === "nudge"}
              disabled={nudge.trim() === ""}
              onClick={() => void steer("nudge", "nudge", { text: nudge }).then((ok) => ok && setNudge(""))}
            >
              Send
            </Button>
          </Group>
        </Stack>
      )}

      {(canStart || canRetry || (canStop && !bannerHasStop)) && (
        <Stack gap="xs">
          <Group align="flex-end">
            {canStart && (
              <Button loading={busy === "control"} onClick={() => void steer("control", "start")}>
                Start build
              </Button>
            )}
            {canRetry && (
              <>
                <TextInput label="Retry note (optional)" value={retryNote} onChange={(e) => setRetryNote(e.currentTarget.value)} style={{ flex: 1 }} />
                <Button
                  loading={busy === "control"}
                  onClick={() => void steer("control", "retry", retryNote.trim() ? { note: retryNote.trim() } : {}).then((ok) => ok && setRetryNote(""))}
                >
                  Retry
                </Button>
                {prOpen && (
                  <Text size="sm" c="dimmed">
                    Close the PR first, then retry
                  </Text>
                )}
              </>
            )}
            {canStop && !bannerHasStop && stopButton}
          </Group>
          {errors.control && (
            <Text c="red" size="sm" role="alert">
              {errors.control}
            </Text>
          )}
        </Stack>
      )}
      <StopWorkDialog
        itemId={item.id}
        itemKey={item.externalKey}
        opened={stopOpen}
        onClose={() => setStopOpen(false)}
        onStopped={() => {
          setStopOpen(false);
          void load();
        }}
      />
      {item.state === "ready" && item.buildQueuedAt !== null && !active && <Text c="dimmed">Queued to build.</Text>}

      {run && prHref && (
        <Group gap="xs">
          <Anchor href={prHref} target="_blank" rel="noopener noreferrer">
            {run.prNumber === null ? "Pull request" : `PR #${run.prNumber}`}
          </Anchor>
          {run.draft && <Badge variant="light">Draft</Badge>}
        </Group>
      )}
      {runs.length > 0 && <PastAttempts runs={runs} />}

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
        {events.map((event: ItemEvent) => (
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
