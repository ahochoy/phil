-- The web redesign: what the new screens show about a project and about a merged item.
--
-- projects gains an icon (one of eight blobs), a description, a list of docs and links (JSON, a list of
-- name and url), and archived_at (when the project was archived; NULL while it is active). items gains
-- merged_at, the time ticket sync recorded the merge: updated_at moves after a merge and a run's end is not
-- the merge, so neither can date it. Items already merged take updated_at as the best guess.
ALTER TABLE projects ADD COLUMN icon TEXT NOT NULL DEFAULT 'pebble' CHECK (icon IN ('pebble', 'bean', 'drop', 'clover', 'cloud', 'kidney', 'star', 'wave'));
ALTER TABLE projects ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE projects ADD COLUMN links_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE projects ADD COLUMN archived_at INTEGER;

ALTER TABLE items ADD COLUMN merged_at INTEGER;
UPDATE items SET merged_at = updated_at WHERE state = 'merged';
