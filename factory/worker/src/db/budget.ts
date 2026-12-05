// The factory budget's storage: its settings, the notification log and the spend queries the Ledger and the
// settings screens read. Nothing here decides anything; the Ledger applies the limits.
import type { SqlDb } from "./sql";

export type BudgetSettings = {
  weekLimitUsd: number;
  monthLimitUsd: number;
  // Percentages of a limit at which an alert goes out.
  thresholds: number[];
  // IANA name; weeks and months start at 00:00 in it.
  timezone: string;
};

export type NotifyEventKind = "budget_threshold" | "budget_reached" | "needs_you" | "pr_opened" | "build_failed" | "ticket_sync_failed";

export type NotificationSettings = {
  enabled: boolean;
  email: string;
  events: Record<NotifyEventKind, boolean>;
};

export type FactorySettings = { budget: BudgetSettings; notifications: NotificationSettings };

export const DEFAULT_BUDGET: BudgetSettings = {
  weekLimitUsd: 5,
  monthLimitUsd: 25,
  thresholds: [40, 60, 80, 90],
  timezone: "UTC",
};

const EVENT_KINDS: NotifyEventKind[] = ["budget_threshold", "budget_reached", "needs_you", "pr_opened", "build_failed", "ticket_sync_failed"];

// The row stores only what was saved; anything missing takes its default when read.
type StoredSettings = { budget?: Partial<BudgetSettings>; notifications?: Partial<Omit<NotificationSettings, "events">> & { events?: Partial<Record<NotifyEventKind, boolean>> } };

export async function getFactorySettings(db: SqlDb, defaultEmail: string | undefined): Promise<FactorySettings> {
  const row = await db.first<{ json: string }>("SELECT json FROM factory_settings WHERE id = 1", []);
  const stored = (row ? JSON.parse(row.json) : {}) as StoredSettings;
  const events = {} as Record<NotifyEventKind, boolean>;
  for (const kind of EVENT_KINDS) events[kind] = stored.notifications?.events?.[kind] ?? true;
  return {
    budget: { ...DEFAULT_BUDGET, ...stored.budget },
    notifications: { enabled: stored.notifications?.enabled ?? true, email: stored.notifications?.email ?? defaultEmail ?? "", events },
  };
}

// Replaces one key of the JSON row in a single statement, so saving one half never loses the other.
async function putHalf(db: SqlDb, key: "budget" | "notifications", value: unknown): Promise<void> {
  const json = JSON.stringify(value);
  const now = Date.now();
  await db.run(
    `INSERT INTO factory_settings (id, json, updated_at) VALUES (1, json_object(?, json(?)), ?)
     ON CONFLICT (id) DO UPDATE SET json = json_set(factory_settings.json, ?, json(?)), updated_at = excluded.updated_at`,
    [key, json, now, `$.${key}`, json],
  );
}

export async function putBudgetSettings(db: SqlDb, b: BudgetSettings): Promise<void> {
  await putHalf(db, "budget", b);
}

export async function putNotificationSettings(db: SqlDb, n: NotificationSettings): Promise<void> {
  await putHalf(db, "notifications", n);
}

export type NotificationLog = {
  id: string;
  key: string;
  kind: string;
  subject: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  error: string | null;
  createdAt: number;
  sentAt: number | null;
};

type NotificationRow = {
  id: string;
  key: string;
  kind: string;
  subject: string;
  status: NotificationLog["status"];
  attempts: number;
  error: string | null;
  created_at: number;
  sent_at: number | null;
};

// Claims a notification key before sending. Returns the new row's id, or null when the key was already
// claimed (that event has been, or is being, sent).
export async function claimNotification(
  db: SqlDb,
  n: { key: string; kind: string; subject: string; now: number },
): Promise<string | null> {
  const id = crypto.randomUUID();
  const changed = await db.run(
    `INSERT INTO notifications (id, key, kind, subject, status, attempts, created_at)
     VALUES (?, ?, ?, ?, 'pending', 0, ?)
     ON CONFLICT (key) DO NOTHING`,
    [id, n.key, n.kind, n.subject, n.now],
  );
  return changed === 0 ? null : id;
}

export async function finishNotification(
  db: SqlDb,
  id: string,
  r: { status: "sent" | "failed"; attempts: number; error: string | null; now: number },
): Promise<void> {
  await db.run("UPDATE notifications SET status = ?, attempts = ?, error = ?, sent_at = ? WHERE id = ?", [
    r.status,
    r.attempts,
    r.error,
    r.status === "sent" ? r.now : null,
    id,
  ]);
}

export async function listNotifications(db: SqlDb, limit: number): Promise<NotificationLog[]> {
  const rows = await db.all<NotificationRow>("SELECT * FROM notifications ORDER BY created_at DESC, rowid DESC LIMIT ?", [limit]);
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    kind: r.kind,
    subject: r.subject,
    status: r.status,
    attempts: r.attempts,
    error: r.error,
    createdAt: r.created_at,
    sentAt: r.sent_at,
  }));
}

// What the factory has spent on model calls at or after sinceMs.
export async function spendSince(db: SqlDb, sinceMs: number): Promise<number> {
  const row = await db.first<{ total: number }>("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM model_calls WHERE at >= ?", [sinceMs]);
  return row?.total ?? 0;
}

export type SpendBreakdown = {
  byProject: { projectId: string | null; name: string | null; costUsd: number; bySteps: Record<string, number> }[];
  byStepModel: { step: string; model: string; costUsd: number }[];
};

// A call belongs to a project through its item, else its chat, else its run; a call with none is unattributed.
export async function spendBreakdown(db: SqlDb, sinceMs: number): Promise<SpendBreakdown> {
  const rows = await db.all<{ project_id: string | null; name: string | null; step: string; model: string; cost: number }>(
    `SELECT COALESCE(i.project_id, c.project_id, r.project_id) AS project_id, p.name AS name,
            mc.step AS step, mc.model AS model, SUM(mc.cost_usd) AS cost
     FROM model_calls mc
     LEFT JOIN items i ON i.id = mc.item_id
     LEFT JOIN chats c ON c.id = mc.chat_id
     LEFT JOIN runs r ON r.id = mc.run_id
     LEFT JOIN projects p ON p.id = COALESCE(i.project_id, c.project_id, r.project_id)
     WHERE mc.at >= ?
     GROUP BY COALESCE(i.project_id, c.project_id, r.project_id), mc.step, mc.model`,
    [sinceMs],
  );
  const projects = new Map<string | null, SpendBreakdown["byProject"][number]>();
  const stepModels = new Map<string, { step: string; model: string; costUsd: number }>();
  for (const row of rows) {
    const project = projects.get(row.project_id) ?? { projectId: row.project_id, name: row.name, costUsd: 0, bySteps: {} };
    project.costUsd += row.cost;
    project.bySteps[row.step] = (project.bySteps[row.step] ?? 0) + row.cost;
    projects.set(row.project_id, project);
    const key = `${row.step}\u0000${row.model}`;
    const stepModel = stepModels.get(key) ?? { step: row.step, model: row.model, costUsd: 0 };
    stepModel.costUsd += row.cost;
    stepModels.set(key, stepModel);
  }
  return {
    byProject: [...projects.values()].sort((a, b) => b.costUsd - a.costUsd),
    byStepModel: [...stepModels.values()].sort((a, b) => b.costUsd - a.costUsd),
  };
}

// The estimate a build start reserves: what the factory's last 10 ended runs cost on average, or $1 until
// there are 3 to go on. Runs that cost nothing (dropped before they started, replaced) don't count.
export async function averageBuildCostUsd(db: SqlDb): Promise<number> {
  const rows = await db.all<{ spent_usd: number }>(
    "SELECT spent_usd FROM runs WHERE ended_at IS NOT NULL AND spent_usd > 0 ORDER BY ended_at DESC, rowid DESC LIMIT 10",
    [],
  );
  if (rows.length < 3) return 1;
  return rows.reduce((sum, r) => sum + r.spent_usd, 0) / rows.length;
}
