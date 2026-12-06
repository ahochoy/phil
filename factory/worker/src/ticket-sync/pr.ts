// A pull request Phil opened was merged or closed. One handler for the GitHub webhook and the 15-minute
// safety check, idempotent per PR: the runs' pr_state is final once recorded, and every queued update is keyed
// `pr:<projectId>:<n>:*`, so a replay (or the other path seeing the same close) adds nothing. Phil never merges
// or closes a PR; this only records what happened and tells the ticket. Nothing here talks to the ticket API:
// rows go to the queue (db/ticket-updates.ts) for the ProjectAgent's delivery.
import { type Item, type Project, eventStatement, findRunsByPr, getItem, latestRun, openPrRuns } from "../db/repo";
import type { SqlDb } from "../db/sql";
import { type NewUpdate, enqueueStatements } from "../db/ticket-updates";
import type { PrClient } from "../run/github-pr";
import { PHIL_LABELS, STEP_LABELS } from "./mapping";

export type PrClosedResult = "recorded" | "already" | "unknown";

/**
 * Records that the project's PR `pr.number` merged or closed, in one batch: its runs' pr_state and
 * pr_closed_at, the item's move, and the ticket's updates.
 * - merged: a pr_open item becomes `merged` (an item stopped or dropped meanwhile keeps its state, but the
 *   merge still happened); whatever the item's state, Phil's step labels go, the "PR merged" status is set
 *   and the ticket gets "PR merged: <url>".
 * - closed on a pr_open item: `phil-failed`, a comment asking for a decision, and an item event `pr_closed`
 *   (the item needs attention until Retry). On any other item: the comment only.
 * A PR opened before ticket sync (pr_state `legacy`, migration 0009) that GitHub dates closed before sync
 * started (`closedAt` < the run's prSyncFrom) is recorded quietly: runs and item as above, but nothing goes
 * to the ticket. Without a `closedAt` (the webhook, which reports a close as it happens) it is told in full.
 * Nor is anything queued for an item dropped because its ticket was deleted.
 * "unknown" when no run of the project has that PR; "already" when it was recorded before.
 */
export async function prClosed(
  db: SqlDb,
  project: Project,
  pr: { number: number; url: string; merged: boolean; closedAt?: number | null },
  now: number,
): Promise<PrClosedResult> {
  const runs = (await findRunsByPr(db, project.repo, pr.number)).filter((r) => r.projectId === project.id);
  if (runs.length === 0) return "unknown";
  if (runs.every((r) => r.prState === "merged" || r.prState === "closed")) return "already";
  // One run opens one PR; a replayed open of the same branch reuses it, so the newest run's item is the one.
  const item = await getItem(db, runs[runs.length - 1].itemId);
  const legacy = runs.find((r) => r.prState === "legacy");
  const quiet = legacy?.prSyncFrom != null && pr.closedAt != null && pr.closedAt < legacy.prSyncFrom;
  const statements: { sql: string; params: unknown[] }[] = [
    {
      sql: `UPDATE runs SET pr_state = ?, pr_closed_at = ?
            WHERE project_id = ? AND pr_number = ? AND (pr_state IS NULL OR pr_state IN ('open', 'legacy'))`,
      params: [pr.merged ? "merged" : "closed", now, project.id, pr.number],
    },
  ];
  if (item) {
    // An item retried since (after a Stop, its PR left open) is on a newer attempt: this PR no longer moves it.
    const current = (await latestRun(db, item.id))?.prNumber === pr.number;
    const { moves, updates } = itemChanges(project, item, current, pr);
    const tell = !quiet && !(await ticketDeleted(db, item));
    statements.push(...moves, ...(tell ? enqueueStatements(item, updates, now) : []));
  }
  await db.batch(statements);
  return "recorded";
}

// The item was dropped because its ticket was deleted: nothing can be written to it (and a write would only
// fail, and email).
async function ticketDeleted(db: SqlDb, item: Item): Promise<boolean> {
  if (item.state !== "dropped") return false;
  const row = await db.first<{ reason: string | null }>(
    `SELECT json_extract(detail_json, '$.reason') AS reason FROM item_events
     WHERE item_id = ? AND kind = 'dropped' ORDER BY at DESC, rowid DESC LIMIT 1`,
    [item.id],
  );
  return row?.reason === "deleted";
}

// What the close does to the item (moves: its state, its events) and what the ticket hears (updates).
function itemChanges(
  project: Project,
  item: Item,
  current: boolean,
  pr: { number: number; url: string; merged: boolean },
): { moves: { sql: string; params: unknown[] }[]; updates: NewUpdate[] } {
  const key = `pr:${project.id}:${pr.number}`;
  if (pr.merged) {
    const at = Date.now();
    return {
      moves: current
        ? [
            {
              sql: "UPDATE items SET state = 'merged', updated_at = ?, merged_at = ? WHERE id = ? AND state = 'pr_open'",
              params: [at, at, item.id],
            },
          ]
        : [],
      updates: [
        ...STEP_LABELS.map((label): NewUpdate => ({ key: `${key}:unlabel:${label}`, kind: "remove_label", label })),
        { key: `${key}:status`, kind: "status", step: "pr_merged" },
        { key: `${key}:comment`, kind: "comment", body: `PR merged: ${pr.url}` },
      ],
    };
  }
  if (item.state !== "pr_open" || !current) {
    return { moves: [], updates: [{ key: `${key}:comment`, kind: "comment", body: `PR closed without merging: ${pr.url}.` }] };
  }
  return {
    moves: [eventStatement(item.id, "pr_closed", { prNumber: pr.number, prUrl: pr.url })],
    updates: [
      { key: `${key}:label`, kind: "add_label", label: PHIL_LABELS.failed },
      { key: `${key}:comment`, kind: "comment", body: `PR closed without merging: ${pr.url}. Needs a decision in the factory.` },
    ],
  };
}

/**
 * A pr_open item's ticket was closed (not cancelled): GitHub is asked about the item's PR. Merged: recorded
 * through prClosed ("merged"), and the work isn't stopped. Otherwise (or with no PR): "stop". Throws if
 * GitHub can't be asked.
 */
export async function closedTicketPr(db: SqlDb, project: Project, item: Item, github: PrClient, now: number): Promise<"merged" | "stop"> {
  const run = await latestRun(db, item.id);
  if (run?.prNumber == null) return "stop";
  const pr = await github.getPullRequest(project.repo, run.prNumber);
  if (!pr.merged) return "stop";
  await prClosed(
    db,
    project,
    { number: run.prNumber, url: run.prUrl ?? `https://github.com/${project.repo}/pull/${run.prNumber}`, merged: true, closedAt: pr.closedAt },
    now,
  );
  return "merged";
}

/**
 * Closes that GitHub couldn't be asked about when the ticket closed (the ProjectAgent's storage
 * `closedCheck:<itemId>`): `stop` stops and drops the item, `settled` forgets the check.
 */
export type ClosedCheck = { itemId: string; deliveryId: string };
export type ClosedChecks = {
  list(): Promise<ClosedCheck[]>;
  stop(item: Item, check: ClosedCheck): Promise<void>;
  settled(check: ClosedCheck): Promise<void>;
};

/**
 * The safety check: first settles `closed` checks as closedTicketPr would have (one whose item is no longer
 * pr_open, merged or stopped meanwhile, is only forgotten). Then asks GitHub for each of the project's PRs
 * not yet recorded merged or closed (whatever its item's state) and records a close the webhook missed
 * through prClosed. One lookup failing is logged and doesn't stop the others; it is asked again at the next
 * check.
 */
export async function checkOpenPrs(db: SqlDb, project: Project, github: PrClient, now: number, closed?: ClosedChecks): Promise<void> {
  for (const check of closed ? await closed.list() : []) {
    try {
      const item = await getItem(db, check.itemId);
      if (item?.state === "pr_open" && (await closedTicketPr(db, project, item, github, now)) === "stop") await closed?.stop(item, check);
      await closed?.settled(check);
    } catch (err) {
      console.error("ticket_sync.closed_check_failed", { projectId: project.id, itemId: check.itemId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  for (const run of await openPrRuns(db, project.id)) {
    const prNumber = run.prNumber as number;
    try {
      const pr = await github.getPullRequest(project.repo, prNumber);
      if (pr.state !== "closed") continue;
      await prClosed(
        db,
        project,
        { number: prNumber, url: run.prUrl ?? `https://github.com/${project.repo}/pull/${prNumber}`, merged: pr.merged, closedAt: pr.closedAt },
        now,
      );
    } catch (err) {
      console.error("ticket_sync.pr_check_failed", { projectId: project.id, prNumber, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
