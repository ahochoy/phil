-- Phase 2: building a ready item into a pull request.
--
-- items gains build_queued_at (when the user queued the item to be built; NULL if not queued) and the
-- states building, pr_open, failed and stopped. SQLite can't change a CHECK constraint in place, so the
-- table is rebuilt and its rows copied over.

CREATE TABLE items_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('linear', 'github')),
  external_id TEXT NOT NULL,
  external_key TEXT NOT NULL,
  external_url TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('triaging', 'checking', 'waiting', 'ready', 'dropped', 'building', 'pr_open', 'failed', 'stopped')),
  path TEXT CHECK (path IS NULL OR path IN ('quick', 'full', 'high_risk')),
  path_reasons_json TEXT NOT NULL DEFAULT '[]',
  open_questions_json TEXT NOT NULL DEFAULT '[]',
  thread_id TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  -- Milliseconds timestamp of the LAST waking event, reset on every event; NULL if none pending.
  pending_since INTEGER,
  -- When the item was queued to build; NULL if it isn't queued. The oldest queued ready item builds next.
  build_queued_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, source_kind, external_id)
);

INSERT INTO items_new (id, project_id, source_kind, external_id, external_key, external_url, title, state, path,
                       path_reasons_json, open_questions_json, thread_id, cost_usd, input_tokens, output_tokens,
                       cache_read_tokens, cache_write_tokens, pending_since, created_at, updated_at)
SELECT id, project_id, source_kind, external_id, external_key, external_url, title, state, path,
       path_reasons_json, open_questions_json, thread_id, cost_usd, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, pending_since, created_at, updated_at
FROM items;

DROP TABLE items;

ALTER TABLE items_new RENAME TO items;

CREATE INDEX items_by_project ON items (project_id, created_at);

-- One row per build attempt of an item.
CREATE TABLE runs (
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
  question_kind TEXT CHECK (question_kind IS NULL OR question_kind IN ('ask', 'budget')),
  nudges_json TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER,
  ended_at INTEGER,
  last_activity_at INTEGER,
  stage_times_json TEXT NOT NULL DEFAULT '{}',
  outcome TEXT,
  branch_pushed INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX runs_by_item ON runs (item_id, attempt);
CREATE INDEX runs_by_project ON runs (project_id, status);

-- A run's feed, in the order things happened.
CREATE TABLE run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);

CREATE INDEX run_events_by_run ON run_events (run_id, id);

ALTER TABLE model_calls ADD COLUMN run_id TEXT;
