-- Ticket changes Phil proposes or makes from a chat, one row per field (one label per row). In
-- cautious mode a row waits as 'pending' for the user's tap; in trusted mode it is applied at once.

CREATE TABLE chat_changes (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  -- The order rows were proposed in within the chat; Apply runs them in this order.
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('update', 'pick_up')),
  external_id TEXT NOT NULL,
  external_key TEXT NOT NULL,
  title TEXT NOT NULL,
  -- For people to read: the field's name and its old and new values as names, not IDs.
  field TEXT NOT NULL,
  from_value TEXT,
  to_value TEXT NOT NULL,
  -- The TicketChanges for this one field ('{}' for pick_up).
  changes_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'failed', 'cancelled')),
  error TEXT,
  created_at INTEGER NOT NULL,
  applied_at INTEGER
);

CREATE INDEX chat_changes_chat ON chat_changes (chat_id, status);
