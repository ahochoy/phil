// Repository over the app tables in migrations/0002_app.sql. Written against SqlDb, not D1Database.
// Timestamps are integer milliseconds; IDs come from crypto.randomUUID().
import type { TicketSyncSettings } from "../ticket-sync/mapping";
import type { SqlDb } from "./sql";
import { type SyncState, syncStates } from "./ticket-updates";

export type SourceKind = "linear" | "github";
export type ItemState =
  | "triaging"
  | "checking"
  | "waiting"
  | "ready"
  | "dropped"
  | "building"
  | "pr_open"
  | "failed"
  | "stopped"
  | "merged";

// The states in which an item is still being worked on: Stop applies to these, and a ticket that closes or
// loses the phil label drops them.
export const WORKING_STATES: ReadonlySet<ItemState> = new Set<ItemState>(["triaging", "checking", "waiting", "ready", "building", "pr_open"]);

export type Path = "quick" | "full" | "high_risk";
export type Step =
  | "converse"
  | "readiness"
  | "triage"
  | "classify_mention"
  | "match_ticket"
  | "plan"
  | "build"
  | "review"
  | "review_strong";

export type Registry = "npm" | "pypi" | "crates" | "go" | "rubygems";

export type ProjectSettings = {
  models?: Partial<Record<Step, string>>;
  trace?: boolean;
  logPayloads?: boolean;
  // Whether a change Phil proposes in chat waits for the user's tap ("cautious") or is applied at once
  // and reported afterwards ("trusted"). Unset means cautious.
  actionMode?: ActionMode;
  // The most one build attempt may spend, in USD. Unset means DEFAULT_BUILD_BUDGET_USD.
  buildBudgetUsd?: number;
  // The package registries a build's sandbox may reach, besides GitHub and the model endpoints.
  registries?: Registry[];
  // How Phil moves the ticket as work progresses. Unset means the defaults (defaultTicketSync).
  ticketSync?: TicketSyncSettings;
};

export type ActionMode = "cautious" | "trusted";

export function actionMode(project: Project): ActionMode {
  return project.settings.actionMode ?? "cautious";
}

const DEFAULT_BUILD_BUDGET_USD = 5;

export function buildBudget(project: Project): number {
  return project.settings.buildBudgetUsd ?? DEFAULT_BUILD_BUDGET_USD;
}

const REGISTRY_HOSTS: Record<Registry, string[]> = {
  npm: ["registry.npmjs.org"],
  pypi: ["pypi.org", "files.pythonhosted.org"],
  crates: ["crates.io", "static.crates.io", "index.crates.io"],
  go: ["proxy.golang.org", "sum.golang.org"],
  rubygems: ["rubygems.org", "index.rubygems.org"],
};

export function registryHosts(project: Project): string[] {
  return (project.settings.registries ?? []).flatMap((registry) => REGISTRY_HOSTS[registry]);
}

// The eight project icons. The web app keeps its own copy of this list.
export const ICON_NAMES = ["pebble", "bean", "drop", "clover", "cloud", "kidney", "star", "wave"] as const;
export type IconName = (typeof ICON_NAMES)[number];

export type ProjectLink = { name: string; url: string };

// True for an absolute http or https URL.
export function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export type Project = {
  id: string;
  name: string;
  sourceKind: SourceKind;
  // Linear team ID or Linear project ID, or `owner/repo` for GitHub.
  sourceRef: string;
  // Linear only, and only when sourceRef is a Linear project: the ID of that project's team. The
  // source-overlap rule needs it to tell whether the project sits inside a team another project covers.
  sourceParentRef?: string;
  repo: string;
  status: "active" | "paused";
  specMd: string;
  contextMd: string;
  policyMd: string;
  settings: ProjectSettings;
  icon: IconName;
  description: string;
  links: ProjectLink[];
  // Milliseconds timestamp of when the project was archived; null while it is active.
  archivedAt: number | null;
};

// What createProject takes: the screen fields are optional and default to a pebble with no description or links.
export type NewProject = Omit<Project, "id" | "icon" | "description" | "links" | "archivedAt"> &
  Partial<Pick<Project, "icon" | "description" | "links" | "archivedAt">>;

export type Item = {
  id: string;
  projectId: string;
  sourceKind: SourceKind;
  externalId: string;
  externalKey: string;
  externalUrl: string;
  title: string;
  state: ItemState;
  path: Path | null;
  pathReasons: string[];
  openQuestions: string[];
  threadId: string;
  costUsd: number;
  // Milliseconds timestamp of the LAST waking event, reset on every event; null when nothing is
  // pending. The alarm runs the item once now >= pendingSince + COALESCE_MS.
  pendingSince: number | null;
  // Milliseconds timestamp of when the item was queued to build; null when it isn't queued.
  buildQueuedAt: number | null;
  // The ticket's status id before Phil first moved it (Stop restores it); null if Phil hasn't moved it.
  ticketStatusBefore: string | null;
  // The last status id Phil wrote to the ticket; null if none. Phil moves the ticket again only while it
  // still sits there.
  lastWrittenStatus: string | null;
  // Milliseconds timestamp of the last change to the row (every setItem and upsert refresh): the
  // queue page's "last activity".
  updatedAt: number;
  // Milliseconds timestamp of when ticket sync recorded the merge; null until the item is merged.
  mergedAt: number | null;
  createdAt: number;
};

export type Chat = {
  id: string;
  projectId: string;
  title: string;
  itemId: string | null;
  state: string;
  createdAt: number;
};

export type ItemEvent = {
  id: string;
  itemId: string | null;
  at: number;
  kind: string;
  detail: Record<string, unknown>;
};

export class SourceOverlapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceOverlapError";
  }
}

// ---------- Projects ----------

type ProjectRow = {
  id: string;
  name: string;
  source_kind: SourceKind;
  source_ref: string;
  source_parent_ref: string | null;
  repo: string;
  status: "active" | "paused";
  spec_md: string;
  context_md: string;
  policy_md: string;
  settings_json: string;
  icon: IconName;
  description: string;
  links_json: string;
  archived_at: number | null;
};

function projectFromRow(row: ProjectRow): Project {
  const project: Project = {
    id: row.id,
    name: row.name,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref,
    repo: row.repo,
    status: row.status,
    specMd: row.spec_md,
    contextMd: row.context_md,
    policyMd: row.policy_md,
    settings: JSON.parse(row.settings_json) as ProjectSettings,
    icon: row.icon,
    description: row.description,
    links: JSON.parse(row.links_json) as ProjectLink[],
    archivedAt: row.archived_at,
  };
  if (row.source_parent_ref !== null) project.sourceParentRef = row.source_parent_ref;
  return project;
}

// No two projects may cover the same source. For Linear, a project inside a covered team overlaps
// that team, and a team overlaps any covered project inside it. One query covers all three cases:
// the same ref, an existing team that is the new project's parent, and an existing project whose
// parent is the new ref (a null parent never matches, since NULL = x is not true).
async function assertNoOverlap(
  db: SqlDb,
  source: { kind: SourceKind; ref: string; parentRef: string | null },
  excludeId: string | null,
): Promise<void> {
  const clash =
    source.kind === "github"
      ? await db.first<{ id: string }>(
          "SELECT id FROM projects WHERE source_kind = 'github' AND LOWER(source_ref) = LOWER(?) AND id IS NOT ?",
          [source.ref, excludeId],
        )
      : await db.first<{ id: string }>(
          `SELECT id FROM projects
           WHERE source_kind = 'linear' AND id IS NOT ?
             AND (source_ref = ? OR source_ref = ? OR source_parent_ref = ?)`,
          [excludeId, source.ref, source.parentRef, source.ref],
        );
  if (clash) {
    throw new SourceOverlapError(`${source.kind} source ${source.ref} is already covered by another project`);
  }
}

// GitHub treats owner/repo case-insensitively and webhooks send the canonical case, so GitHub refs and
// the code repo are stored in lowercase and matched that way. Linear refs are UUIDs and left alone.
function normalizeProject<T extends { repo: string; sourceKind: SourceKind; sourceRef: string }>(project: T): T {
  return {
    ...project,
    repo: project.repo.toLowerCase(),
    ...(project.sourceKind === "github" ? { sourceRef: project.sourceRef.toLowerCase() } : {}),
  };
}

export async function createProject(db: SqlDb, raw: NewProject): Promise<Project> {
  const input = normalizeProject(raw);
  const icon = input.icon ?? "pebble";
  const description = input.description ?? "";
  const links = input.links ?? [];
  const archivedAt = input.archivedAt ?? null;
  await assertNoOverlap(
    db,
    { kind: input.sourceKind, ref: input.sourceRef, parentRef: input.sourceParentRef ?? null },
    null,
  );
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.run(
    `INSERT INTO projects (id, name, source_kind, source_ref, source_parent_ref, repo, status,
                           spec_md, context_md, policy_md, settings_json, icon, description, links_json,
                           archived_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.name,
      input.sourceKind,
      input.sourceRef,
      input.sourceParentRef ?? null,
      input.repo,
      input.status,
      input.specMd,
      input.contextMd,
      input.policyMd,
      JSON.stringify(input.settings),
      icon,
      description,
      JSON.stringify(links),
      archivedAt,
      now,
      now,
    ],
  );
  return { ...input, id, icon, description, links, archivedAt };
}

export async function getProject(db: SqlDb, id: string): Promise<Project | null> {
  const row = await db.first<ProjectRow>("SELECT * FROM projects WHERE id = ?", [id]);
  return row ? projectFromRow(row) : null;
}

export async function listProjects(db: SqlDb): Promise<Project[]> {
  const rows = await db.all<ProjectRow>("SELECT * FROM projects ORDER BY created_at, id", []);
  return rows.map(projectFromRow);
}

export async function updateProject(db: SqlDb, id: string, patch: Partial<Omit<Project, "id">>): Promise<Project> {
  const current = await getProject(db, id);
  if (!current) throw new Error(`project ${id} not found`);
  const next: Project = normalizeProject({ ...current, ...patch });
  // An explicit undefined clears the parent, since the spread above would otherwise keep it.
  if ("sourceParentRef" in patch && patch.sourceParentRef === undefined) delete next.sourceParentRef;
  const sourceChanged =
    next.sourceKind !== current.sourceKind ||
    next.sourceRef !== current.sourceRef ||
    (next.sourceParentRef ?? null) !== (current.sourceParentRef ?? null);
  if (sourceChanged) {
    await assertNoOverlap(db, { kind: next.sourceKind, ref: next.sourceRef, parentRef: next.sourceParentRef ?? null }, id);
  }
  await db.run(
    `UPDATE projects SET name = ?, source_kind = ?, source_ref = ?, source_parent_ref = ?, repo = ?, status = ?,
                         spec_md = ?, context_md = ?, policy_md = ?, settings_json = ?, icon = ?, description = ?,
                         links_json = ?, archived_at = ?, updated_at = ?
     WHERE id = ?`,
    [
      next.name,
      next.sourceKind,
      next.sourceRef,
      next.sourceParentRef ?? null,
      next.repo,
      next.status,
      next.specMd,
      next.contextMd,
      next.policyMd,
      JSON.stringify(next.settings),
      next.icon,
      next.description,
      JSON.stringify(next.links),
      next.archivedAt,
      Date.now(),
      id,
    ],
  );
  return next;
}

// The project that covers a ticket source. `parentRef` is the Linear team of a Linear project: the
// project itself wins if a project covers it, otherwise the project covering its team.
export async function findProjectBySource(
  db: SqlDb,
  kind: SourceKind,
  ref: string,
  parentRef?: string,
): Promise<Project | null> {
  if (kind === "github") {
    // Stored lowercase; LOWER() also covers a row written before that rule.
    const row = await db.first<ProjectRow>("SELECT * FROM projects WHERE source_kind = 'github' AND LOWER(source_ref) = ? LIMIT 1", [
      ref.toLowerCase(),
    ]);
    return row ? projectFromRow(row) : null;
  }
  const row = await db.first<ProjectRow>(
    `SELECT * FROM projects
     WHERE source_kind = ? AND (source_ref = ? OR source_ref = ?)
     ORDER BY (source_ref = ?) DESC LIMIT 1`,
    [kind, ref, parentRef ?? null, ref],
  );
  return row ? projectFromRow(row) : null;
}

// ---------- Items ----------

type ItemRow = {
  id: string;
  project_id: string;
  source_kind: SourceKind;
  external_id: string;
  external_key: string;
  external_url: string;
  title: string;
  state: ItemState;
  path: Path | null;
  path_reasons_json: string;
  open_questions_json: string;
  thread_id: string;
  cost_usd: number;
  pending_since: number | null;
  build_queued_at: number | null;
  ticket_status_before: string | null;
  last_written_status: string | null;
  updated_at: number;
  merged_at: number | null;
  created_at: number;
};

function itemFromRow(row: ItemRow): Item {
  return {
    id: row.id,
    projectId: row.project_id,
    sourceKind: row.source_kind,
    externalId: row.external_id,
    externalKey: row.external_key,
    externalUrl: row.external_url,
    title: row.title,
    state: row.state,
    path: row.path,
    pathReasons: JSON.parse(row.path_reasons_json) as string[],
    openQuestions: JSON.parse(row.open_questions_json) as string[],
    threadId: row.thread_id,
    costUsd: row.cost_usd,
    pendingSince: row.pending_since,
    buildQueuedAt: row.build_queued_at,
    ticketStatusBefore: row.ticket_status_before,
    lastWrittenStatus: row.last_written_status,
    updatedAt: row.updated_at,
    mergedAt: row.merged_at,
    createdAt: row.created_at,
  };
}

export async function getItem(db: SqlDb, id: string): Promise<Item | null> {
  const row = await db.first<ItemRow>("SELECT * FROM items WHERE id = ?", [id]);
  return row ? itemFromRow(row) : null;
}

export async function getItemByExternal(
  db: SqlDb,
  projectId: string,
  kind: SourceKind,
  externalId: string,
): Promise<Item | null> {
  const row = await db.first<ItemRow>(
    "SELECT * FROM items WHERE project_id = ? AND source_kind = ? AND external_id = ?",
    [projectId, kind, externalId],
  );
  return row ? itemFromRow(row) : null;
}

export async function listItems(db: SqlDb, projectId: string): Promise<Item[]> {
  const rows = await db.all<ItemRow>("SELECT * FROM items WHERE project_id = ? ORDER BY created_at, id", [projectId]);
  return rows.map(itemFromRow);
}

// One item per ticket. A known ticket returns its existing item (created: false) with the ticket's
// key, URL and title refreshed; a new one starts at `triaging`.
export async function upsertItem(
  db: SqlDb,
  projectId: string,
  ticketRef: { kind: SourceKind; externalId: string; externalKey: string; externalUrl: string; title: string },
): Promise<{ item: Item; created: boolean }> {
  const existing = await getItemByExternal(db, projectId, ticketRef.kind, ticketRef.externalId);
  if (existing) {
    await db.run("UPDATE items SET external_key = ?, external_url = ?, title = ?, updated_at = ? WHERE id = ?", [
      ticketRef.externalKey,
      ticketRef.externalUrl,
      ticketRef.title,
      Date.now(),
      existing.id,
    ]);
    const item = (await getItem(db, existing.id)) as Item;
    return { item, created: false };
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  await db.run(
    `INSERT INTO items (id, project_id, source_kind, external_id, external_key, external_url, title,
                        state, thread_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'triaging', ?, ?, ?)`,
    [id, projectId, ticketRef.kind, ticketRef.externalId, ticketRef.externalKey, ticketRef.externalUrl, ticketRef.title, `item:${id}`, now, now],
  );
  return { item: (await getItem(db, id)) as Item, created: true };
}

const ITEM_COLUMNS: Record<string, { column: string; json?: boolean }> = {
  sourceKind: { column: "source_kind" },
  externalId: { column: "external_id" },
  externalKey: { column: "external_key" },
  externalUrl: { column: "external_url" },
  title: { column: "title" },
  state: { column: "state" },
  path: { column: "path" },
  pathReasons: { column: "path_reasons_json", json: true },
  openQuestions: { column: "open_questions_json", json: true },
  threadId: { column: "thread_id" },
  costUsd: { column: "cost_usd" },
  pendingSince: { column: "pending_since" },
  buildQueuedAt: { column: "build_queued_at" },
  ticketStatusBefore: { column: "ticket_status_before" },
  lastWrittenStatus: { column: "last_written_status" },
  createdAt: { column: "created_at" },
};

export async function setItem(db: SqlDb, id: string, patch: Partial<Item>): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const spec = ITEM_COLUMNS[key];
    if (!spec) throw new Error(`cannot set item field ${key}`);
    sets.push(`${spec.column} = ?`);
    params.push(spec.json ? JSON.stringify(value) : value);
  }
  if (sets.length === 0) return;
  sets.push("updated_at = ?");
  params.push(Date.now(), id);
  await db.run(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`, params);
}

/**
 * Sets a build's item state, unless the item was dropped meanwhile (its ticket closed or lost the phil
 * label): a run that ends after that must not bring the item back.
 */
export async function setItemStateUnlessDropped(db: SqlDb, id: string, state: ItemState): Promise<void> {
  await db.run("UPDATE items SET state = ?, updated_at = ? WHERE id = ? AND state != 'dropped'", [state, Date.now(), id]);
}

/** Moves the item to `to` only while it is `from` (a revision's end: building back to pr_open). */
export async function setItemStateFrom(db: SqlDb, id: string, from: ItemState, to: ItemState): Promise<void> {
  await db.run("UPDATE items SET state = ?, updated_at = ? WHERE id = ? AND state = ?", [to, Date.now(), id, from]);
}

// ---------- Events and usage ----------

export async function appendEvent(
  db: SqlDb,
  itemId: string | null,
  kind: string,
  detail: object,
): Promise<void> {
  const { sql, params } = eventStatement(itemId, kind, detail);
  await db.run(sql, params);
}

// appendEvent as a statement, for a db.batch that records the event with other writes.
export function eventStatement(itemId: string | null, kind: string, detail: object): { sql: string; params: unknown[] } {
  return {
    sql: "INSERT INTO item_events (id, item_id, at, kind, detail_json) VALUES (?, ?, ?, ?, ?)",
    params: [crypto.randomUUID(), itemId, Date.now(), kind, JSON.stringify(detail)],
  };
}

export async function listEvents(db: SqlDb, itemId: string): Promise<ItemEvent[]> {
  const rows = await db.all<{ id: string; item_id: string | null; at: number; kind: string; detail_json: string }>(
    "SELECT * FROM item_events WHERE item_id = ? ORDER BY at, rowid",
    [itemId],
  );
  return rows.map((r) => ({
    id: r.id,
    itemId: r.item_id,
    at: r.at,
    kind: r.kind,
    detail: JSON.parse(r.detail_json) as Record<string, unknown>,
  }));
}

// ---------- Needs attention ----------

/**
 * Why an item is stuck with nothing scheduled, for the web app and `@phil status`:
 * - "parked": triage failed too many times in a row (a provider outage, or posting kept failing);
 * - "check_failed": the last pass ended on an invalid judgement, which isn't retried automatically
 *   (to protect spend).
 * Either way a trusted `@phil recheck` runs it again.
 * - "pr_closed": a pr_open item's pull request was closed without merging; Retry (or nothing) is Andrew's
 *   call.
 * Null otherwise, and for ready or dropped items.
 */
export type NeedsAttention = "check_failed" | "parked" | "pr_closed" | null;

const ACTIVE: ReadonlySet<ItemState> = new Set(["triaging", "checking", "waiting"]);
const PARK_KINDS = new Set(["triage_parked", "unparked"]);
// How a pass ends or moves on; check_failed counts only while it is the latest of these.
const PASS_KINDS = new Set(["check_failed", "triaged", "checked", "asked", "ready"]);
// A PR closed without merging counts until a Retry follows it.
const PR_KINDS = new Set(["pr_closed", "retry_requested"]);
const ATTENTION_KINDS = [...PARK_KINDS, ...PASS_KINDS, ...PR_KINDS];

/** Needs attention, from the item and its event kinds oldest first. */
export function attentionFrom(item: Pick<Item, "state" | "pendingSince">, kinds: string[]): NeedsAttention {
  const latest = (among: Set<string>) => [...kinds].reverse().find((k) => among.has(k));
  if (item.state === "pr_open") return latest(PR_KINDS) === "pr_closed" ? "pr_closed" : null;
  if (!ACTIVE.has(item.state)) return null;
  if (latest(PARK_KINDS) === "triage_parked") return "parked";
  // Scheduled (a wake, a recheck, or a retry's backoff): it isn't stuck.
  if (item.pendingSince !== null) return null;
  return latest(PASS_KINDS) === "check_failed" ? "check_failed" : null;
}

export async function itemAttention(db: SqlDb, item: Item): Promise<NeedsAttention> {
  const rows = await db.all<{ kind: string }>(
    `SELECT kind FROM item_events WHERE item_id = ? AND kind IN (${ATTENTION_KINDS.map(() => "?").join(", ")}) ORDER BY at, rowid`,
    [item.id, ...ATTENTION_KINDS],
  );
  return attentionFrom(item, rows.map((r) => r.kind));
}

/** A running build with no sign of life for this long is stuck. */
export const STUCK_AFTER_MS = 300_000;

/** What the queue shows of an item's latest run. */
export type RunSummary = {
  status: RunStatus;
  stage: RunStage;
  startedAt: number | null;
  lastActivityAt: number | null;
  endedAt: number | null;
  spentUsd: number;
  prUrl: string | null;
  draft: boolean;
  outcome: string | null;
  stuck: boolean;
  needsYou: boolean;
};

export function summarizeRun(run: Run, now: number): RunSummary {
  return {
    status: run.status,
    stage: run.stage,
    startedAt: run.startedAt,
    lastActivityAt: run.lastActivityAt,
    endedAt: run.endedAt,
    spentUsd: run.spentUsd,
    prUrl: run.prUrl,
    draft: run.draft,
    outcome: run.outcome,
    // A run that never wrote a line has nothing to be quiet since: it counts from when it started.
    stuck: run.status === "running" && now - (run.lastActivityAt ?? run.startedAt ?? now) > STUCK_AFTER_MS,
    needsYou: run.status === "needs_you",
  };
}

const WAITS_TO_START: ReadonlySet<ItemState> = new Set(["ready", "checking", "waiting"]);

/**
 * Why the factory budget is holding an item, for the queue: the text of the run's `factory_budget` pause, or
 * of the item's latest `budget_wait` event while that is still its latest event and the item hasn't started
 * (no event is appended when a build later starts, so a stale wait must not show on a building item).
 */
export function budgetReasonFrom(item: Pick<Item, "state">, run: Run | undefined, latest: { kind: string; detail_json: string } | undefined): string | null {
  if (run?.status === "needs_you" && run.questionKind === "factory_budget") return run.question;
  if (latest?.kind !== "budget_wait") return null;
  if (!WAITS_TO_START.has(item.state) && run?.status !== "queued") return null;
  const text = (JSON.parse(latest.detail_json) as { text?: unknown }).text;
  return typeof text === "string" ? text : null;
}

/**
 * A project's items, each with whether it needs attention, why the factory budget holds it, its latest run
 * (null if never built) and whether its ticket is in sync with the factory.
 */
export async function listItemsWithAttention(
  db: SqlDb,
  projectId: string,
  now: number = Date.now(),
): Promise<Array<Item & { needsAttention: NeedsAttention; budgetReason: string | null; run: RunSummary | null; syncState: SyncState }>> {
  const items = await listItems(db, projectId);
  const syncOf = await syncStates(db, projectId);
  const runRows = await db.all<RunRow>(
    "SELECT * FROM runs r WHERE r.project_id = ? AND r.attempt = (SELECT MAX(attempt) FROM runs WHERE item_id = r.item_id)",
    [projectId],
  );
  const latestRuns = new Map(runRows.map((row) => [row.item_id, runFromRow(row)]));
  const rows = await db.all<{ item_id: string; kind: string }>(
    `SELECT e.item_id, e.kind FROM item_events e JOIN items i ON i.id = e.item_id
     WHERE i.project_id = ? AND e.kind IN (${ATTENTION_KINDS.map(() => "?").join(", ")}) ORDER BY e.at, e.rowid`,
    [projectId, ...ATTENTION_KINDS],
  );
  const kinds = new Map<string, string[]>();
  for (const row of rows) kinds.set(row.item_id, [...(kinds.get(row.item_id) ?? []), row.kind]);
  const latestRows = await db.all<{ item_id: string; kind: string; detail_json: string }>(
    `SELECT e.item_id, e.kind, e.detail_json FROM item_events e JOIN items i ON i.id = e.item_id
     WHERE i.project_id = ? AND e.rowid = (SELECT rowid FROM item_events WHERE item_id = e.item_id ORDER BY at DESC, rowid DESC LIMIT 1)`,
    [projectId],
  );
  const latestEvents = new Map(latestRows.map((row) => [row.item_id, row]));
  return items.map((item) => {
    const run = latestRuns.get(item.id);
    return {
      ...item,
      needsAttention: attentionFrom(item, kinds.get(item.id) ?? []),
      budgetReason: budgetReasonFrom(item, run, latestEvents.get(item.id)),
      run: run ? summarizeRun(run, now) : null,
      syncState: syncOf.get(item.id) ?? "in_sync",
    };
  });
}

// Phil's own comments, so the webhook handler can ignore the events they cause. Each
// `comment_posted` event records the comment's external ID as `detail.commentId`.
export async function philCommentIds(db: SqlDb, itemId: string): Promise<Set<string>> {
  const events = await listEvents(db, itemId);
  const ids = new Set<string>();
  for (const event of events) {
    if (event.kind === "comment_posted" && typeof event.detail.commentId === "string") ids.add(event.detail.commentId);
  }
  return ids;
}

export async function recordModelCall(
  db: SqlDb,
  call: {
    itemId?: string;
    chatId?: string;
    // The build run the call belongs to; its cost also counts against the run's budget.
    runId?: string;
    step: Step;
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
    gatewayLogId?: string;
  },
): Promise<void> {
  const statements = [
    {
      sql: `INSERT INTO model_calls (id, item_id, chat_id, run_id, step, model, input_tokens, output_tokens,
                                     cache_read_tokens, cache_write_tokens, cost_usd, gateway_log_id, at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        crypto.randomUUID(),
        call.itemId ?? null,
        call.chatId ?? null,
        call.runId ?? null,
        call.step,
        call.model,
        call.inputTokens,
        call.outputTokens,
        call.cacheReadTokens,
        call.cacheWriteTokens,
        call.costUsd,
        call.gatewayLogId ?? null,
        Date.now(),
      ] as unknown[],
    },
  ];
  if (call.itemId) {
    statements.push({
      sql: `UPDATE items SET cost_usd = cost_usd + ?, input_tokens = input_tokens + ?,
                             output_tokens = output_tokens + ?, cache_read_tokens = cache_read_tokens + ?,
                             cache_write_tokens = cache_write_tokens + ?
            WHERE id = ?`,
      params: [call.costUsd, call.inputTokens, call.outputTokens, call.cacheReadTokens, call.cacheWriteTokens, call.itemId],
    });
  }
  if (call.runId) {
    statements.push({ sql: "UPDATE runs SET spent_usd = spent_usd + ? WHERE id = ?", params: [call.costUsd, call.runId] });
  }
  await db.batch(statements);
}

export type ModelCall = {
  id: string;
  itemId: string | null;
  chatId: string | null;
  step: Step;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  gatewayLogId: string | null;
  at: number;
};

type ModelCallRow = {
  id: string;
  item_id: string | null;
  chat_id: string | null;
  step: Step;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  gateway_log_id: string | null;
  at: number;
};

// An item's model calls, oldest first, for the item page's per-step cost.
export async function listModelCalls(db: SqlDb, itemId: string): Promise<ModelCall[]> {
  const rows = await db.all<ModelCallRow>("SELECT * FROM model_calls WHERE item_id = ? ORDER BY at, rowid", [itemId]);
  return rows.map((r) => ({
    id: r.id,
    itemId: r.item_id,
    chatId: r.chat_id,
    step: r.step,
    model: r.model,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    costUsd: r.cost_usd,
    gatewayLogId: r.gateway_log_id,
    at: r.at,
  }));
}

// ---------- Runs ----------

export type RunStatus = "queued" | "running" | "needs_you" | "held" | "stopped" | "failed" | "pr_open";
export type RunStage = "setup" | "plan" | "build" | "review" | "pr";
export type PrState = "open" | "merged" | "closed" | "legacy";
// A build makes the PR; a revision changes the PR a build opened.
export type RunKind = "build" | "revision";

// One build attempt of an item. `held` means the project is paused.
export type Run = {
  id: string;
  itemId: string;
  projectId: string;
  kind: RunKind;
  attempt: number;
  status: RunStatus;
  stage: RunStage;
  round: number;
  branch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  // The PR's state as last seen on GitHub; null until a PR exists. `legacy`: opened before ticket sync, not
  // yet seen since (migration 0009); it counts as open.
  prState: PrState | null;
  // Milliseconds timestamp of when the PR merged or closed; null while it is open.
  prClosedAt: number | null;
  // A legacy PR's: when ticket sync started. A close GitHub dates before it doesn't reach the ticket.
  prSyncFrom: number | null;
  draft: boolean;
  budgetUsd: number;
  spentUsd: number;
  question: string | null;
  questionKind: "ask" | "budget" | "factory_budget" | null;
  nudges: string[];
  startedAt: number | null;
  endedAt: number | null;
  lastActivityAt: number | null;
  stageTimes: Partial<Record<RunStage, { start: number; end?: number }>>;
  outcome: string | null;
  branchPushed: boolean;
};

type RunRow = {
  id: string;
  item_id: string;
  project_id: string;
  kind: RunKind;
  attempt: number;
  status: RunStatus;
  stage: RunStage;
  round: number;
  branch: string | null;
  pr_number: number | null;
  pr_url: string | null;
  pr_state: PrState | null;
  pr_closed_at: number | null;
  pr_sync_from: number | null;
  draft: number;
  budget_usd: number;
  spent_usd: number;
  question: string | null;
  question_kind: "ask" | "budget" | "factory_budget" | null;
  nudges_json: string;
  started_at: number | null;
  ended_at: number | null;
  last_activity_at: number | null;
  stage_times_json: string;
  outcome: string | null;
  branch_pushed: number;
};

function runFromRow(row: RunRow): Run {
  return {
    id: row.id,
    itemId: row.item_id,
    projectId: row.project_id,
    kind: row.kind,
    attempt: row.attempt,
    status: row.status,
    stage: row.stage,
    round: row.round,
    branch: row.branch,
    prNumber: row.pr_number,
    prUrl: row.pr_url,
    prState: row.pr_state,
    prClosedAt: row.pr_closed_at,
    prSyncFrom: row.pr_sync_from,
    draft: row.draft === 1,
    budgetUsd: row.budget_usd,
    spentUsd: row.spent_usd,
    question: row.question,
    questionKind: row.question_kind,
    nudges: JSON.parse(row.nudges_json) as string[],
    startedAt: row.started_at,
    endedAt: row.ended_at,
    lastActivityAt: row.last_activity_at,
    stageTimes: JSON.parse(row.stage_times_json) as Run["stageTimes"],
    outcome: row.outcome,
    branchPushed: row.branch_pushed === 1,
  };
}

// A new run is "queued" with no start time; the run agent sets "running" when it starts. A revision
// run starts with the number, link and state of the PR it changes; a build gets its PR later.
export async function createRun(
  db: SqlDb,
  item: Pick<Item, "id" | "projectId">,
  input: {
    attempt: number;
    budgetUsd: number;
    branch: string | null;
    kind?: RunKind;
    prNumber?: number | null;
    prUrl?: string | null;
    prState?: PrState | null;
    draft?: boolean;
  },
): Promise<Run> {
  const id = crypto.randomUUID();
  await db.run(
    `INSERT INTO runs (id, item_id, project_id, kind, attempt, status, stage, branch, pr_number, pr_url, pr_state, budget_usd, draft)
     VALUES (?, ?, ?, ?, ?, 'queued', 'setup', ?, ?, ?, ?, ?, ?)`,
    [
      id,
      item.id,
      item.projectId,
      input.kind ?? "build",
      input.attempt,
      input.branch,
      input.prNumber ?? null,
      input.prUrl ?? null,
      input.prState ?? null,
      input.budgetUsd,
      input.draft ? 1 : 0,
    ],
  );
  return (await getRun(db, id)) as Run;
}

export async function getRun(db: SqlDb, id: string): Promise<Run | null> {
  const row = await db.first<RunRow>("SELECT * FROM runs WHERE id = ?", [id]);
  return row ? runFromRow(row) : null;
}

const RUN_COLUMNS: Record<string, { column: string; json?: boolean; bool?: boolean }> = {
  status: { column: "status" },
  stage: { column: "stage" },
  round: { column: "round" },
  branch: { column: "branch" },
  prNumber: { column: "pr_number" },
  prUrl: { column: "pr_url" },
  prState: { column: "pr_state" },
  prClosedAt: { column: "pr_closed_at" },
  prSyncFrom: { column: "pr_sync_from" },
  draft: { column: "draft", bool: true },
  budgetUsd: { column: "budget_usd" },
  spentUsd: { column: "spent_usd" },
  question: { column: "question" },
  questionKind: { column: "question_kind" },
  nudges: { column: "nudges_json", json: true },
  startedAt: { column: "started_at" },
  endedAt: { column: "ended_at" },
  lastActivityAt: { column: "last_activity_at" },
  stageTimes: { column: "stage_times_json", json: true },
  outcome: { column: "outcome" },
  branchPushed: { column: "branch_pushed", bool: true },
};

/**
 * Sets the run's fields. With `onlyFrom`, only while its status is one of those (in the same
 * statement, so a status written meanwhile by someone else is never overwritten). True if a row
 * changed: false when `onlyFrom` didn't match (or there was nothing to set).
 */
export async function updateRun(db: SqlDb, id: string, patch: Partial<Run>, onlyFrom?: readonly RunStatus[]): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const spec = RUN_COLUMNS[key];
    if (!spec) throw new Error(`cannot set run field ${key}`);
    sets.push(`${spec.column} = ?`);
    params.push(spec.json ? JSON.stringify(value) : spec.bool ? (value ? 1 : 0) : value);
  }
  if (sets.length === 0) return false;
  params.push(id);
  if (onlyFrom === undefined) return (await db.run(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`, params)) > 0;
  if (onlyFrom.length === 0) return false;
  params.push(...onlyFrom);
  const sql = `UPDATE runs SET ${sets.join(", ")} WHERE id = ? AND status IN (${onlyFrom.map(() => "?").join(", ")})`;
  return (await db.run(sql, params)) > 0;
}

// The item's newest attempt.
export async function latestRun(db: SqlDb, itemId: string): Promise<Run | null> {
  const row = await db.first<RunRow>("SELECT * FROM runs WHERE item_id = ? ORDER BY attempt DESC LIMIT 1", [itemId]);
  return row ? runFromRow(row) : null;
}

// The project's run that is building right now (status "running").
export async function activeRun(db: SqlDb, projectId: string): Promise<Run | null> {
  const row = await db.first<RunRow>("SELECT * FROM runs WHERE project_id = ? AND status = 'running' LIMIT 1", [projectId]);
  return row ? runFromRow(row) : null;
}

// The project's runs with one of these statuses, oldest first: by start time (a run never started,
// last), then by when the row was made.
export async function listProjectRuns(db: SqlDb, projectId: string, statuses: RunStatus[]): Promise<Run[]> {
  if (statuses.length === 0) return [];
  const rows = await db.all<RunRow>(
    `SELECT * FROM runs WHERE project_id = ? AND status IN (${statuses.map(() => "?").join(", ")})
     ORDER BY started_at IS NULL, started_at, rowid`,
    [projectId, ...statuses],
  );
  return rows.map(runFromRow);
}

export async function listRuns(db: SqlDb, itemId: string): Promise<Run[]> {
  const rows = await db.all<RunRow>("SELECT * FROM runs WHERE item_id = ? ORDER BY attempt", [itemId]);
  return rows.map(runFromRow);
}

// Every run whose PR is `prNumber` of `repo` (owner/repo, any case): the projects building into that repo.
export async function findRunsByPr(db: SqlDb, repo: string, prNumber: number): Promise<Run[]> {
  const rows = await db.all<RunRow>(
    `SELECT r.* FROM runs r JOIN projects p ON p.id = r.project_id
     WHERE lower(p.repo) = lower(?) AND r.pr_number = ? ORDER BY r.rowid`,
    [repo, prNumber],
  );
  return rows.map(runFromRow);
}

// The project's PRs not yet recorded merged or closed (legacy ones included): one run per PR number (the
// newest attempt).
export async function openPrRuns(db: SqlDb, projectId: string): Promise<Run[]> {
  const rows = await db.all<RunRow>(
    `SELECT * FROM runs r
     WHERE r.project_id = ? AND r.pr_number IS NOT NULL AND (r.pr_state IS NULL OR r.pr_state IN ('open', 'legacy'))
       AND r.rowid = (SELECT MAX(r2.rowid) FROM runs r2
                      WHERE r2.project_id = r.project_id AND r2.pr_number = r.pr_number
                        AND (r2.pr_state IS NULL OR r2.pr_state IN ('open', 'legacy')))
     ORDER BY r.rowid`,
    [projectId],
  );
  return rows.map(runFromRow);
}

// The item queued longest for the build slot, by when it was queued: a ready item queued to build, or a
// pr_open item with a revision waiting (the ProjectAgent keeps the revision itself; see builds.ts).
export async function nextQueuedItem(db: SqlDb, projectId: string): Promise<Item | null> {
  const row = await db.first<ItemRow>(
    `SELECT * FROM items WHERE project_id = ? AND state IN ('ready', 'pr_open') AND build_queued_at IS NOT NULL
     ORDER BY build_queued_at, id LIMIT 1`,
    [projectId],
  );
  return row ? itemFromRow(row) : null;
}

// ---------- Run feed ----------

export type RunEvent = { id: number; runId: string; itemId: string; at: number; kind: string; text: string };

// Adds a line to a run's feed and marks the run active at that moment (the stuck check reads it).
// The longest feed line kept, in characters (code points): longer ones end in an ellipsis.
const RUN_EVENT_MAX_CHARS = 2_000;

function capFeedLine(text: string): string {
  if (text.length <= RUN_EVENT_MAX_CHARS) return text;
  const chars = [...text];
  return chars.length <= RUN_EVENT_MAX_CHARS ? text : `${chars.slice(0, RUN_EVENT_MAX_CHARS - 1).join("")}…`;
}

export async function appendRunEvent(db: SqlDb, run: Pick<Run, "id" | "itemId">, kind: string, text: string): Promise<void> {
  const at = Date.now();
  await db.batch([
    { sql: "INSERT INTO run_events (run_id, item_id, at, kind, text) VALUES (?, ?, ?, ?, ?)", params: [run.id, run.itemId, at, kind, capFeedLine(text)] },
    { sql: "UPDATE runs SET last_activity_at = ? WHERE id = ?", params: [at, run.id] },
  ]);
}

type RunEventRow = { id: number; run_id: string; item_id: string; at: number; kind: string; text: string };

/**
 * A run's feed, oldest first. `afterId` returns only the lines added since that one; `limit` caps it:
 * the lines right after `afterId`, or without one the latest `limit` lines.
 */
export async function listRunEvents(db: SqlDb, runId: string, afterId?: number, limit?: number): Promise<RunEvent[]> {
  let rows: RunEventRow[];
  if (limit === undefined) {
    rows = await db.all<RunEventRow>("SELECT * FROM run_events WHERE run_id = ? AND id > ? ORDER BY id", [runId, afterId ?? 0]);
  } else if (afterId === undefined) {
    rows = await db.all<RunEventRow>("SELECT * FROM (SELECT * FROM run_events WHERE run_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id", [runId, limit]);
  } else {
    rows = await db.all<RunEventRow>("SELECT * FROM run_events WHERE run_id = ? AND id > ? ORDER BY id LIMIT ?", [runId, afterId, limit]);
  }
  return rows.map((r) => ({ id: r.id, runId: r.run_id, itemId: r.item_id, at: r.at, kind: r.kind, text: r.text }));
}

// ---------- Deliveries and chats ----------

// True the first time a webhook delivery is seen, false for a redelivery.
export async function recordDelivery(db: SqlDb, source: SourceKind, deliveryId: string): Promise<boolean> {
  const row = await db.first<{ delivery_id: string }>(
    "INSERT INTO deliveries (source, delivery_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING delivery_id",
    [source, deliveryId, Date.now()],
  );
  return row !== null;
}

type ChatRow = { id: string; project_id: string; title: string; item_id: string | null; state: string; created_at: number };

function chatFromRow(row: ChatRow): Chat {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    itemId: row.item_id,
    state: row.state,
    createdAt: row.created_at,
  };
}

export async function createChat(db: SqlDb, projectId: string): Promise<Chat> {
  const chat: Chat = { id: crypto.randomUUID(), projectId, title: "New chat", itemId: null, state: "open", createdAt: Date.now() };
  await db.run("INSERT INTO chats (id, project_id, title, item_id, state, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
    chat.id,
    chat.projectId,
    chat.title,
    chat.itemId,
    chat.state,
    chat.createdAt,
  ]);
  return chat;
}

export async function getChat(db: SqlDb, id: string): Promise<Chat | null> {
  const row = await db.first<ChatRow>("SELECT * FROM chats WHERE id = ?", [id]);
  return row ? chatFromRow(row) : null;
}

export async function setChat(db: SqlDb, id: string, patch: Partial<Pick<Chat, "title" | "itemId" | "state">>): Promise<void> {
  const current = await getChat(db, id);
  if (!current) throw new Error(`chat ${id} not found`);
  const next = { ...current, ...patch };
  await db.run("UPDATE chats SET title = ?, item_id = ?, state = ? WHERE id = ?", [next.title, next.itemId, next.state, id]);
}

// ---------- Chat attachments ----------

export type AttachmentKind = "text" | "image";

// A file a user attached in the chat; the bytes are in R2 under `r2Key`. A file is uploaded first
// (`chatId` and `sentAt` null), then claimed by the chat whose message sends it.
export type Attachment = {
  id: string;
  projectId: string;
  chatId: string | null;
  name: string;
  kind: AttachmentKind;
  mime: string;
  size: number;
  // The number of lines in a text file; null for an image.
  lines: number | null;
  r2Key: string;
  createdAt: number;
  sentAt: number | null;
};

// What a message and the chat show of an attachment.
export type AttachmentRef = Pick<Attachment, "id" | "name" | "kind" | "mime" | "size" | "lines">;

type AttachmentRow = {
  id: string;
  project_id: string;
  chat_id: string | null;
  name: string;
  kind: AttachmentKind;
  mime: string;
  size: number;
  lines: number | null;
  r2_key: string;
  created_at: number;
  sent_at: number | null;
};

function attachmentFromRow(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    projectId: row.project_id,
    chatId: row.chat_id,
    name: row.name,
    kind: row.kind,
    mime: row.mime,
    size: row.size,
    lines: row.lines,
    r2Key: row.r2_key,
    createdAt: row.created_at,
    sentAt: row.sent_at,
  };
}

// Records an uploaded file, not yet sent.
export async function insertAttachment(db: SqlDb, a: Omit<Attachment, "chatId" | "sentAt">): Promise<void> {
  await db.run(
    `INSERT INTO chat_attachments (id, project_id, chat_id, name, kind, mime, size, lines, r2_key, created_at, sent_at)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [a.id, a.projectId, a.name, a.kind, a.mime, a.size, a.lines, a.r2Key, a.createdAt],
  );
}

export async function getAttachment(db: SqlDb, id: string): Promise<Attachment | null> {
  const row = await db.first<AttachmentRow>("SELECT * FROM chat_attachments WHERE id = ?", [id]);
  return row ? attachmentFromRow(row) : null;
}

/**
 * Claims the files for a chat: each must belong to the project and be unsent or already sent to this chat.
 * A claimed file gets the chat and the time (a repeat claim keeps the first time). `ok` has the claimed
 * files in the order given; `refused` has the ids that are unknown, another project's, or another chat's.
 */
export async function claimAttachments(
  db: SqlDb,
  projectId: string,
  chatId: string,
  ids: string[],
  now: number,
): Promise<{ ok: AttachmentRef[]; refused: string[] }> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { ok: [], refused: [] };
  // Each UPDATE is atomic, so two chats never both claim a file. The batch can't return rows, so the
  // claimed files are read back after it.
  await db.batch(
    unique.map((id) => ({
      sql: `UPDATE chat_attachments SET chat_id = ?, sent_at = COALESCE(sent_at, ?)
            WHERE id = ? AND project_id = ? AND (chat_id IS NULL OR chat_id = ?)`,
      params: [chatId, now, id, projectId, chatId],
    })),
  );
  const rows = await db.all<AttachmentRow>(
    `SELECT * FROM chat_attachments WHERE project_id = ? AND chat_id = ? AND id IN (${unique.map(() => "?").join(", ")})`,
    [projectId, chatId, ...unique],
  );
  const claimed = new Map(rows.map((row) => [row.id, row]));
  const ok: AttachmentRef[] = [];
  const refused: string[] = [];
  for (const id of unique) {
    const row = claimed.get(id);
    if (!row) refused.push(id);
    else ok.push({ id: row.id, name: row.name, kind: row.kind, mime: row.mime, size: row.size, lines: row.lines });
  }
  return { ok, refused };
}

// The project's uploads nobody sent, created before `before` (a milliseconds timestamp), oldest first.
export async function staleUnsentAttachments(db: SqlDb, projectId: string, before: number): Promise<Attachment[]> {
  const rows = await db.all<AttachmentRow>(
    "SELECT * FROM chat_attachments WHERE project_id = ? AND sent_at IS NULL AND created_at < ? ORDER BY created_at, rowid",
    [projectId, before],
  );
  return rows.map(attachmentFromRow);
}

export async function deleteAttachment(db: SqlDb, id: string): Promise<void> {
  await db.run("DELETE FROM chat_attachments WHERE id = ?", [id]);
}
