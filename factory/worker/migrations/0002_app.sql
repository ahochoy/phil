-- App tables. Timestamps are integer milliseconds since the epoch. JSON columns hold text.

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('linear', 'github')),
  -- Linear team or Linear project ID, or `owner/repo` for GitHub.
  source_ref TEXT NOT NULL,
  -- Only for a Linear project: the ID of the Linear team it belongs to. NULL for a team and for
  -- GitHub. The source-overlap rule needs it to tell whether a project sits inside a covered team.
  source_parent_ref TEXT,
  repo TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'paused')),
  spec_md TEXT NOT NULL DEFAULT '',
  context_md TEXT NOT NULL DEFAULT '',
  policy_md TEXT NOT NULL DEFAULT '',
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (source_kind, source_ref)
);

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('linear', 'github')),
  external_id TEXT NOT NULL,
  external_key TEXT NOT NULL,
  external_url TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('triaging', 'checking', 'waiting', 'ready', 'dropped')),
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
  -- The alarm runs the item once now >= pending_since + COALESCE_MS (this coalesces events).
  pending_since INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, source_kind, external_id)
);

CREATE INDEX items_by_project ON items (project_id, created_at);

CREATE TABLE item_events (
  id TEXT PRIMARY KEY,
  -- NULL for events that belong to no item (for example, webhooks for an uncovered source).
  item_id TEXT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX item_events_by_item ON item_events (item_id, at);

CREATE TABLE chats (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  title TEXT NOT NULL,
  item_id TEXT,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX chats_by_project ON chats (project_id, created_at);

CREATE TABLE model_calls (
  id TEXT PRIMARY KEY,
  item_id TEXT,
  chat_id TEXT,
  step TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  gateway_log_id TEXT,
  at INTEGER NOT NULL
);

CREATE INDEX model_calls_by_item ON model_calls (item_id);

-- Webhook delivery IDs already seen, so a redelivered event is ignored.
CREATE TABLE deliveries (
  source TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (source, delivery_id)
);
