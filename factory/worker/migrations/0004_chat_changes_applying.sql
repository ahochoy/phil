-- chat_changes gains an 'applying' status, the ticket's url and claimed_at. Apply claims a row as
-- 'applying' (with claimed_at) before the write and marks it 'applied' after, so a crash in between
-- leaves 'applying', never 'applied' for a write that didn't happen. A row still 'applying' 5 minutes
-- after its claim counts as interrupted and waits for Apply again.
--
-- SQLite can't change a CHECK constraint in place, so the table is rebuilt and its rows copied over.

CREATE TABLE chat_changes_new (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  -- The order rows were proposed in within the chat; Apply runs them in this order.
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('update', 'pick_up')),
  external_id TEXT NOT NULL,
  external_key TEXT NOT NULL,
  -- The ticket's link, taken when the change was proposed. Null on rows from before 0004.
  url TEXT,
  title TEXT NOT NULL,
  -- For people to read: the field's name and its old and new values as names, not IDs.
  field TEXT NOT NULL,
  from_value TEXT,
  to_value TEXT NOT NULL,
  -- The TicketChanges for this one field ('{}' for pick_up).
  changes_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'applying', 'applied', 'failed', 'cancelled')),
  error TEXT,
  created_at INTEGER NOT NULL,
  -- When Apply last claimed the row (set with 'applying').
  claimed_at INTEGER,
  applied_at INTEGER
);

INSERT INTO chat_changes_new (id, chat_id, seq, kind, external_id, external_key, title, field, from_value, to_value,
                              changes_json, status, error, created_at, applied_at)
SELECT id, chat_id, seq, kind, external_id, external_key, title, field, from_value, to_value,
       changes_json, status, error, created_at, applied_at
FROM chat_changes;

DROP TABLE chat_changes;

ALTER TABLE chat_changes_new RENAME TO chat_changes;

CREATE INDEX chat_changes_chat ON chat_changes (chat_id, status);
