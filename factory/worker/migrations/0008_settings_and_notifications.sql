-- The factory budget: one settings row, a log of the notification emails, an index for summing spend by
-- time, and runs.question_kind widened to allow 'factory_budget' (a build paused by the factory's budget).
-- SQLite can't change a CHECK constraint in place, so runs is rebuilt and its rows copied over.
PRAGMA defer_foreign_keys = true;

-- One row (id = 1) holding the budget and notification settings as JSON; a missing row means the defaults.
CREATE TABLE factory_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- One row per notification email. The unique key makes each event send once; pending means claimed but not
-- yet sent.
CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);

CREATE INDEX notifications_by_created ON notifications (created_at);

CREATE INDEX model_calls_by_at ON model_calls (at);

CREATE TABLE runs_new (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  -- held means the project is paused.
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'needs_you', 'held', 'stopped', 'failed', 'pr_open')),
  stage TEXT NOT NULL CHECK (stage IN ('setup', 'plan', 'build', 'review', 'pr')),
  round INTEGER NOT NULL DEFAULT 0,
  branch TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  draft INTEGER NOT NULL DEFAULT 0,
  budget_usd REAL NOT NULL,
  spent_usd REAL NOT NULL DEFAULT 0,
  question TEXT,
  question_kind TEXT CHECK (question_kind IS NULL OR question_kind IN ('ask', 'budget', 'factory_budget')),
  nudges_json TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER,
  ended_at INTEGER,
  last_activity_at INTEGER,
  stage_times_json TEXT NOT NULL DEFAULT '{}',
  outcome TEXT,
  branch_pushed INTEGER NOT NULL DEFAULT 0
);

INSERT INTO runs_new (id, item_id, project_id, attempt, status, stage, round, branch, pr_number, pr_url, draft,
                      budget_usd, spent_usd, question, question_kind, nudges_json, started_at, ended_at,
                      last_activity_at, stage_times_json, outcome, branch_pushed)
SELECT id, item_id, project_id, attempt, status, stage, round, branch, pr_number, pr_url, draft,
       budget_usd, spent_usd, question, question_kind, nudges_json, started_at, ended_at,
       last_activity_at, stage_times_json, outcome, branch_pushed
FROM runs;

DROP TABLE runs;

ALTER TABLE runs_new RENAME TO runs;

CREATE INDEX runs_by_item ON runs (item_id, attempt);
CREATE INDEX runs_by_project ON runs (project_id, status);
