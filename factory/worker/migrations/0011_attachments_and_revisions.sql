-- Chat attachments and PR revisions.
--
-- chat_attachments holds the files a user attaches in the chat. A file is uploaded first (chat_id and sent_at
-- are NULL), then claimed by the chat when a message sends it. The bytes are in R2 under r2_key.
CREATE TABLE chat_attachments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  -- The chat the file was sent in; NULL until then.
  chat_id TEXT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'image')),
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  -- The number of lines in a text file; NULL for an image.
  lines INTEGER,
  r2_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- When a message sent the file; NULL while it is only uploaded.
  sent_at INTEGER
);

CREATE INDEX chat_attachments_by_chat ON chat_attachments (chat_id);

-- Finds uploads nobody sent, oldest first, so the pump can delete them.
CREATE INDEX chat_attachments_by_unsent ON chat_attachments (sent_at, created_at);

-- A run is a build of an item, or a revision of the PR a build opened.
ALTER TABLE runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'build' CHECK (kind IN ('build', 'revision'));

-- chat_changes gains the kinds 'rerun_checks' and 'revise_pr'. SQLite can't change a CHECK constraint in place,
-- so the table is rebuilt (as 0004 did) and its rows copied over.
CREATE TABLE chat_changes_new (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  -- The order rows were proposed in within the chat; Apply runs them in this order.
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('update', 'pick_up', 'rerun_checks', 'revise_pr')),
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

INSERT INTO chat_changes_new (id, chat_id, seq, kind, external_id, external_key, url, title, field, from_value, to_value,
                              changes_json, status, error, created_at, claimed_at, applied_at)
SELECT id, chat_id, seq, kind, external_id, external_key, url, title, field, from_value, to_value,
       changes_json, status, error, created_at, claimed_at, applied_at
FROM chat_changes;

DROP TABLE chat_changes;

ALTER TABLE chat_changes_new RENAME TO chat_changes;

CREATE INDEX chat_changes_chat ON chat_changes (chat_id, status);
