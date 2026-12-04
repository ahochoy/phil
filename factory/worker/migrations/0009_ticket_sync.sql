-- Phase 3: keeping the ticket in step with the build.
--
-- items gains the merged state and two columns for the ticket's status (what it was before Phil moved it, and
-- the last status Phil wrote). SQLite can't change a CHECK constraint in place, so items is rebuilt and its
-- rows copied over. runs records the PR's state. ticket_updates is the queue of writes to the ticket that the
-- project agent delivers.
PRAGMA defer_foreign_keys = true;

CREATE TABLE items_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('linear', 'github')),
  external_id TEXT NOT NULL,
  external_key TEXT NOT NULL,
  external_url TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('triaging', 'checking', 'waiting', 'ready', 'dropped', 'building', 'pr_open', 'failed', 'stopped', 'merged')),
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
  -- The ticket's status id before Phil first moved it; NULL if Phil hasn't moved it. Stop restores it.
  ticket_status_before TEXT,
  -- The last status id Phil wrote to the ticket; NULL if none. Compare-and-set checks against it.
  last_written_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (project_id, source_kind, external_id)
);

INSERT INTO items_new (id, project_id, source_kind, external_id, external_key, external_url, title, state, path,
                       path_reasons_json, open_questions_json, thread_id, cost_usd, input_tokens, output_tokens,
                       cache_read_tokens, cache_write_tokens, pending_since, build_queued_at, created_at, updated_at)
SELECT id, project_id, source_kind, external_id, external_key, external_url, title, state, path,
       path_reasons_json, open_questions_json, thread_id, cost_usd, input_tokens, output_tokens,
       cache_read_tokens, cache_write_tokens, pending_since, build_queued_at, created_at, updated_at
FROM items;

DROP TABLE items;

ALTER TABLE items_new RENAME TO items;

CREATE INDEX items_by_project ON items (project_id, created_at);

-- The PR's state as last seen on GitHub; NULL until a PR exists. pr_closed_at is when it merged or closed.
ALTER TABLE runs ADD COLUMN pr_state TEXT;
ALTER TABLE runs ADD COLUMN pr_closed_at INTEGER;
-- On a run whose PR was opened before ticket sync (pr_state 'legacy'): when sync started, in milliseconds.
-- Nothing tracked PR closes before, so such a PR may have merged or closed long ago: a close GitHub dates
-- before this is recorded without telling the ticket. NULL on every later run.
ALTER TABLE runs ADD COLUMN pr_sync_from INTEGER;

UPDATE runs SET pr_state = 'legacy', pr_sync_from = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE pr_number IS NOT NULL;

-- Writes to a ticket, in the order they were made (seq, per ticket). The unique idempotency_key makes each
-- write enqueue once. payload_json holds what the kind needs (a step, a label, a comment body).
CREATE TABLE ticket_updates (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  item_id TEXT NOT NULL REFERENCES items (id),
  ticket_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('status', 'add_label', 'remove_label', 'comment')),
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed', 'superseded')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);

CREATE INDEX ticket_updates_due ON ticket_updates (project_id, status, next_attempt_at);
CREATE INDEX ticket_updates_by_ticket ON ticket_updates (project_id, ticket_id, seq);
CREATE INDEX ticket_updates_by_item ON ticket_updates (item_id, status);
