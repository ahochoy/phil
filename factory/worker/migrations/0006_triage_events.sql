-- The first phase an item goes through is called triage (it was called intake). Event kinds are plain text
-- with no CHECK constraint, so existing rows are renamed in place; nothing else stores these kinds.
UPDATE item_events SET kind = 'triage_error' WHERE kind = 'intake_error';
UPDATE item_events SET kind = 'triage_parked' WHERE kind = 'intake_parked';
