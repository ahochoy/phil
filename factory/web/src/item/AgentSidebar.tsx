import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { api, ApiError, type BuildVerb, type Item, type ItemEvent, type QueueItem, type Run } from "../api";
import { boardColumn } from "../board/model";
import { StopWorkDialog } from "../components/StopWorkDialog";
import { attentionReason, formatCost, formatDuration, formatTimer, formatUsd, isActiveRun, OWNER_NAME, safeHref, STUCK_AFTER_MS } from "../format";
import { Chip } from "../ui/Chip";
import { COLUMN_LABEL } from "../ui/columns";
import { DotWave } from "../ui/DotWave";
import { StatusShape } from "../ui/StatusShape";
import { useNow } from "../useNow";
import { ActivityFeed } from "./ActivityFeed";
import styles from "./AgentSidebar.module.css";
import { ItemDetails } from "./ItemDetails";
import { PlanBar } from "./PlanBar";
import { SidebarActions } from "./SidebarActions";
import { useItemDetail } from "./useItemDetail";

/** The places a steering call can fail, each showing its error beside its own controls. */
export type Area = "answer" | "budget" | "nudge" | "sync" | "control";
/** Sends a verb. On success the item reloads; on failure the server's message shows beside `area`. */
export type Steer = (area: Area, verb: BuildVerb, body?: Record<string, unknown>) => Promise<boolean>;

const SOURCE_LABEL = { linear: "Linear", github: "GitHub" } as const;

/** The item as the board sees it, so the sidebar's status matches the item's column. */
function asQueueItem(item: Item, run: Run | null): QueueItem {
  return {
    ...item,
    run: run && {
      status: run.status,
      stage: run.stage,
      startedAt: run.startedAt,
      lastActivityAt: run.lastActivityAt,
      endedAt: run.endedAt,
      spentUsd: run.spentUsd,
      prUrl: run.prUrl,
      draft: run.draft,
      outcome: run.outcome,
      stuck: false,
      needsYou: run.status === "needs_you",
    },
  };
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

/** AGENT, RUNNING and COST. The timer ticks every second while the run is going. */
function Tiles({ run }: { run: Run }) {
  const ticking = run.startedAt !== null && run.endedAt === null && isActiveRun(run.status);
  const now = useNow(ticking);
  const ended = run.endedAt !== null;
  const time = run.startedAt === null ? "Not started" : formatTimer((run.endedAt ?? now) - run.startedAt);
  return (
    <div role="group" aria-label="Run" className={styles.tiles}>
      <div className={styles.tile}>
        <span className={styles.tileLabel}>Agent</span>
        <span className={styles.agent}>
          <span aria-hidden="true" className={styles.agentMark}>
            π
          </span>
          Pi
        </span>
      </div>
      <div className={styles.tile}>
        <span className={styles.tileLabel}>{ended ? "Took" : "Running"}</span>
        <span className={styles.tileValue}>{time}</span>
      </div>
      <div className={styles.tile}>
        <span className={styles.tileLabel}>Cost</span>
        <span className={styles.tileValue}>{`${formatUsd(run.spentUsd)} of ${formatUsd(run.budgetUsd)}`}</span>
      </div>
    </div>
  );
}

/**
 * An item's agent: status and links, the run's tiles and plan, the live feed, what can be done now, and the
 * rest of the item's record under Details. `repo` (owner/name) lets the branch link to GitHub; `onChanged`
 * hears about each change the sidebar makes, so the board can read its items again.
 */
export function AgentSidebar({
  itemId,
  onClose,
  repo,
  onChanged,
  onProject,
}: {
  itemId: string;
  onClose(): void;
  repo?: string;
  onChanged?(): void;
  /** Told which project the item belongs to once it loads, so a page can check it shows the right one. */
  onProject?(projectId: string): void;
}) {
  const { data, error, reload, refreshFailed, trimmed, now } = useItemDetail(itemId);
  const projectId = data?.item.projectId;
  const onProjectRef = useRef(onProject);
  onProjectRef.current = onProject;
  // Once per project, not on every poll.
  useEffect(() => {
    if (projectId !== undefined) onProjectRef.current?.(projectId);
  }, [projectId]);
  const [errors, setErrors] = useState<Partial<Record<Area, string>>>({});
  const [busy, setBusy] = useState<Area | null>(null);
  const [stopOpen, setStopOpen] = useState(false);

  // Errors belong to the item they were made on.
  useEffect(() => {
    setErrors({});
    setStopOpen(false);
  }, [itemId]);

  const steer: Steer = async (area, verb, body) => {
    setBusy(area);
    setErrors((e) => ({ ...e, [area]: undefined }));
    try {
      await api.steer(itemId, verb, body);
    } catch (err) {
      setErrors((e) => ({ ...e, [area]: err instanceof ApiError ? err.message : "Couldn't reach the server. Try again." }));
      return false;
    } finally {
      setBusy(null);
    }
    onChanged?.();
    await reload();
    return true;
  };

  const closeButton = (
    <button type="button" className={styles.close} aria-label="Close agent detail" onClick={onClose}>
      ×
    </button>
  );

  if (error || !data) {
    return (
      <aside aria-label="Agent detail" className={styles.sidebar}>
        <div className={styles.message}>
          {error ? (
            <p role="alert" className={styles.error}>
              {error}
            </p>
          ) : (
            <p className={styles.loading}>
              <DotWave variant="loading" />
              Loading the item
            </p>
          )}
          {closeButton}
        </div>
      </aside>
    );
  }

  const { item, run, events, sync } = data;
  const column = boardColumn(asQueueItem(item, run));
  const statusLabel = column ? COLUMN_LABEL[column] : item.state === "stopped" ? "Stopped" : "Dropped";
  const active = run !== null && isActiveRun(run.status);
  const queuedAgain = item.state === "ready" && item.buildQueuedAt !== null;
  const quietFor = run?.status === "running" ? now - (run.lastActivityAt ?? run.startedAt ?? now) : 0;
  const stuck = run?.status === "running" && quietFor > STUCK_AFTER_MS;
  // Paused on the factory-wide budget: the fix is in Settings, so there is nothing to answer or raise here.
  const factoryPaused = run?.status === "needs_you" && run.questionKind === "factory_budget";
  const waitText = budgetWaitText(item, run, events);
  const ticketHref = safeHref(item.externalUrl);
  const prHref = run?.prUrl?.startsWith("https://github.com/") ? run.prUrl : null;
  const branchHref = run?.branch && run.branchPushed && repo && OWNER_NAME.test(repo) ? safeHref(`https://github.com/${repo}/tree/${encodeURI(run.branch)}`) : null;

  return (
    <aside aria-label={`Agent detail, ${item.externalKey}`} className={styles.sidebar}>
      {/* The top row sits outside .head so it can stay pinned while the rest of the sidebar scrolls. */}
      <div className={styles.topRow}>
        <span className={styles.status}>
          {column && <StatusShape column={column} size={10} live={column === "progress" && run?.status === "running"} />}
          <span>{statusLabel}</span>
          <span aria-hidden="true">·</span>
          <span>{item.externalKey}</span>
        </span>
        <div className={styles.links}>
          {ticketHref && (
            <a className={styles.link} href={ticketHref} target="_blank" rel="noopener noreferrer">
              {SOURCE_LABEL[item.sourceKind]}
            </a>
          )}
          {branchHref && (
            <a className={styles.link} href={branchHref} target="_blank" rel="noopener noreferrer">
              Branch
            </a>
          )}
          {run && prHref && (
            <a className={styles.link} href={prHref} target="_blank" rel="noopener noreferrer">
              {run.prNumber === null ? "Pull request" : `PR #${run.prNumber}`}
            </a>
          )}
          {closeButton}
        </div>
      </div>
      <div className={styles.head}>
        <h2 className={styles.title}>{item.title}</h2>
        {(run?.draft || sync.state !== "in_sync") && (
          <div className={styles.chips}>
            {run && prHref && run.draft && <Chip tone="outline">Draft</Chip>}
            {sync.state === "failed" && <Chip tone="needs">Ticket sync failed</Chip>}
            {sync.state === "retrying" && <Chip tone="review">Ticket sync retrying</Chip>}
          </div>
        )}
        {run && <Tiles run={run} />}
        <PlanBar run={queuedAgain ? null : run} />
      </div>

      <div className={styles.scroll}>
        <div className={styles.notices}>
          {item.needsAttention && (
            <p role="alert" className={styles.alert}>
              <span aria-hidden="true" className={styles.alertMark}>
                ▲
              </span>
              {attentionReason(item.needsAttention)}
            </p>
          )}
          {run?.kind === "revision" && run.prNumber !== null && <p className={styles.note}>{`Revision of PR #${run.prNumber}`}</p>}
          {run && <p className={styles.statusLine}>{statusLine(run, now)}</p>}
          {run && !active && run.outcome && <p className={run.status === "failed" ? styles.failed : styles.note}>{run.outcome}</p>}
          {queuedAgain && !active && <p className={styles.note}>Queued to build.</p>}
          {refreshFailed && (
            <p role="status" className={styles.note}>
              Could not refresh. Trying again.
            </p>
          )}
          {waitText && (
            <p role="status" className={styles.note}>
              {waitText}
            </p>
          )}
          {factoryPaused && run && (
            <div role="status" className={styles.paused}>
              <p className={styles.question}>{run.question}</p>
              <Link to="/settings/budget" className={styles.inlineLink}>
                Settings
              </Link>
            </div>
          )}
          {stuck && (
            <p role="status" className={styles.alert}>
              <span aria-hidden="true" className={styles.alertMark}>
                ▲
              </span>
              {`No activity for ${formatDuration(quietFor)}.`}
            </p>
          )}
        </div>

        {run && <ActivityFeed lines={data.feed} trimmed={trimmed} active={active} />}

        <ItemDetails detail={data} />
      </div>

      <SidebarActions
        detail={data}
        steer={steer}
        busy={busy}
        errors={errors}
        onInvalid={(area, message) => setErrors((e) => ({ ...e, [area]: message }))}
        onStop={() => setStopOpen(true)}
      />

      <StopWorkDialog
        itemId={item.id}
        itemKey={item.externalKey}
        opened={stopOpen}
        onClose={() => setStopOpen(false)}
        onStopped={() => {
          setStopOpen(false);
          onChanged?.();
          void reload();
        }}
      />
    </aside>
  );
}
