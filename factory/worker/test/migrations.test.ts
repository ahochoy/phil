import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, test } from "vitest";
import { d1Sql } from "../src/db/sql";
import { getItem, setItem } from "../src/db/repo";

const db = d1Sql(env.DB);
let migrations: D1Migration[];

beforeAll(async () => {
  migrations = (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS;
  await applyD1Migrations(env.DB, migrations);
});

const migration = (prefix: string) => {
  const found = migrations.find((m) => m.name.startsWith(prefix));
  if (!found) throw new Error(`no migration ${prefix}`);
  return found;
};
const run = async (m: D1Migration) => {
  for (const query of m.queries) await env.DB.prepare(query).run();
};

test("0005 keeps items and allows the run states", async () => {
  // Back to items as 0002 made it (0004 never touched it), with a row, then 0005 again. The model_calls
  // column 0005 adds is already there and can't be added twice, so that statement is skipped.
  await env.DB.prepare("DROP TABLE run_events").run();
  await env.DB.prepare("DROP TABLE runs").run();
  await env.DB.prepare("DROP TABLE items").run();
  for (const query of migration("0002").queries) {
    if (/CREATE TABLE items\b|CREATE INDEX items_by_project/.test(query)) await env.DB.prepare(query).run();
  }
  await db.run(
    `INSERT INTO projects (id, name, source_kind, source_ref, repo, status, created_at, updated_at)
     VALUES ('proj-m5', 'p', 'github', 'acme/m5', 'acme/m5', 'active', 1, 1)`,
    [],
  );
  await db.run(
    `INSERT INTO items (id, project_id, source_kind, external_id, external_key, external_url, title, state, thread_id, cost_usd, created_at, updated_at)
     VALUES ('item-1', 'proj-m5', 'github', '7', '#7', 'https://github.com/acme/app/issues/7', 'A ticket', 'ready', 'item:item-1', 0.5, 10, 20)`,
    [],
  );
  for (const query of migration("0005").queries) {
    if (!/ALTER TABLE model_calls/.test(query)) await env.DB.prepare(query).run();
  }

  const row = await db.first<Record<string, unknown>>("SELECT * FROM items WHERE id = 'item-1'", []);
  expect(row).toMatchObject({ title: "A ticket", state: "ready", cost_usd: 0.5, created_at: 10, updated_at: 20, build_queued_at: null });
  await setItem(db, "item-1", { state: "pr_open" });
  expect((await getItem(db, "item-1"))?.state).toBe("pr_open");
  await expect(db.run("UPDATE items SET state = 'unknown' WHERE id = 'item-1'", [])).rejects.toThrow();
  const index = await db.first<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'items_by_project'", []);
  expect(index?.name).toBe("items_by_project");
});

test("0008 keeps runs and allows factory_budget", async () => {
  // Back to before 0008: its new tables and index gone, runs as 0005 declared it (the budget kind only), with a
  // row and a feed event. Then 0008 again.
  await env.DB.prepare("DROP TABLE factory_settings").run();
  await env.DB.prepare("DROP TABLE notifications").run();
  await env.DB.prepare("DROP INDEX model_calls_by_at").run();
  await env.DB.prepare("DROP TABLE run_events").run();
  await env.DB.prepare("DROP TABLE runs").run();
  for (const query of migration("0005").queries) {
    if (/CREATE TABLE runs\b|CREATE INDEX runs_by_|CREATE TABLE run_events|CREATE INDEX run_events_by_run/.test(query)) {
      await env.DB.prepare(query).run();
    }
  }
  await db.run(
    `INSERT INTO runs (id, item_id, project_id, attempt, status, stage, round, branch, budget_usd, spent_usd, question, question_kind, started_at, ended_at, outcome)
     VALUES ('run-m8', 'item-m8', 'proj-m8', 2, 'needs_you', 'build', 3, 'phil/m8', 4, 1.25, 'More?', 'budget', 10, 20, 'paused')`,
    [],
  );
  await db.run("INSERT INTO run_events (run_id, item_id, at, kind, text) VALUES ('run-m8', 'item-m8', 11, 'note', 'hello')", []);
  await run(migration("0008"));

  const row = await db.first<Record<string, unknown>>("SELECT * FROM runs WHERE id = 'run-m8'", []);
  expect(row).toMatchObject({
    item_id: "item-m8",
    project_id: "proj-m8",
    attempt: 2,
    status: "needs_you",
    stage: "build",
    round: 3,
    branch: "phil/m8",
    budget_usd: 4,
    spent_usd: 1.25,
    question: "More?",
    question_kind: "budget",
    started_at: 10,
    ended_at: 20,
    outcome: "paused",
  });
  expect(await db.all("SELECT text FROM run_events WHERE run_id = 'run-m8'", [])).toEqual([{ text: "hello" }]);

  await db.run("UPDATE runs SET question_kind = 'factory_budget' WHERE id = 'run-m8'", []);
  await expect(db.run("UPDATE runs SET question_kind = 'other' WHERE id = 'run-m8'", [])).rejects.toThrow();
  const indexes = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('runs_by_item', 'runs_by_project', 'model_calls_by_at', 'notifications_by_created') ORDER BY name",
    [],
  );
  expect(indexes.map((i) => i.name)).toEqual(["model_calls_by_at", "notifications_by_created", "runs_by_item", "runs_by_project"]);
});

test("0004 keeps the chat_changes rows 0003 made, and adds applying, url and claimed_at", async () => {
  // Back to the table as 0003 left it, with rows in every status, then 0004 again.
  await env.DB.prepare("DROP TABLE chat_changes").run();
  await run(migration("0003"));
  const statuses = ["pending", "applied", "failed", "cancelled"];
  for (const [i, status] of statuses.entries()) {
    await db.run(
      `INSERT INTO chat_changes (id, chat_id, seq, kind, external_id, external_key, title, field, from_value, to_value,
                                 changes_json, status, error, created_at, applied_at)
       VALUES (?, 'chat-1', ?, 'update', ?, ?, 'A ticket', 'priority', 'Low', 'High', '{"priority":2}', ?, ?, 100, ?)`,
      [`row-${i}`, i + 1, `issue-${i}`, `HHA-${i}`, status, status === "failed" ? "down" : null, status === "applied" ? 200 : null],
    );
  }
  await run(migration("0004"));

  const rows = await db.all<Record<string, unknown>>("SELECT * FROM chat_changes ORDER BY seq", []);
  expect(rows.map((r) => [r.id, r.status, r.error, r.applied_at, r.url, r.claimed_at])).toEqual([
    ["row-0", "pending", null, null, null, null],
    ["row-1", "applied", null, 200, null, null],
    ["row-2", "failed", "down", null, null, null],
    ["row-3", "cancelled", null, null, null, null],
  ]);
  expect(rows[0]).toMatchObject({ chat_id: "chat-1", kind: "update", external_key: "HHA-0", from_value: "Low", to_value: "High", changes_json: '{"priority":2}' });

  await db.run("UPDATE chat_changes SET status = 'applying', claimed_at = 1 WHERE id = 'row-0'", []);
  await expect(db.run("UPDATE chat_changes SET status = 'unknown' WHERE id = 'row-0'", [])).rejects.toThrow();
  const index = await db.first<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'chat_changes_chat'", []);
  expect(index?.name).toBe("chat_changes_chat");
});

test("0006 renames the intake event kinds to triage and leaves other events alone", async () => {
  const kinds = ["intake_error", "intake_parked", "triaged", "unparked"];
  for (const [i, kind] of kinds.entries()) {
    await db.run("INSERT INTO item_events (id, item_id, at, kind, detail_json) VALUES (?, 'item-m6', ?, ?, '{}')", [`ev-m6-${i}`, i + 1, kind]);
  }
  await run(migration("0006"));

  const rows = await db.all<{ kind: string }>("SELECT kind FROM item_events WHERE item_id = 'item-m6' ORDER BY at", []);
  expect(rows.map((r) => r.kind)).toEqual(["triage_error", "triage_parked", "triaged", "unparked"]);
});

test("0009 keeps items and runs, allows merged, backfills pr_state", async () => {
  // Back to before 0009: ticket_updates gone, items and runs as 0005 declared them, with a pr_open item and run
  // (PR 7) and an event in each feed. Then 0009 again.
  await env.DB.prepare("DROP TABLE ticket_updates").run();
  await env.DB.prepare("DROP TABLE run_events").run();
  await env.DB.prepare("DROP TABLE runs").run();
  await env.DB.prepare("DROP TABLE items").run();
  for (const query of migration("0002").queries) {
    if (/CREATE TABLE items\b|CREATE INDEX items_by_project/.test(query)) await env.DB.prepare(query).run();
  }
  for (const query of migration("0005").queries) {
    if (!/ALTER TABLE model_calls/.test(query)) await env.DB.prepare(query).run();
  }
  await db.run(
    `INSERT INTO projects (id, name, source_kind, source_ref, repo, status, created_at, updated_at)
     VALUES ('proj-m9', 'p', 'github', 'acme/m9', 'acme/m9', 'active', 1, 1)`,
    [],
  );
  await db.run(
    `INSERT INTO items (id, project_id, source_kind, external_id, external_key, external_url, title, state, thread_id, cost_usd, created_at, updated_at)
     VALUES ('item-m9', 'proj-m9', 'github', '9', '#9', 'https://github.com/acme/m9/issues/9', 'A ticket', 'pr_open', 'item:item-m9', 0.5, 10, 20)`,
    [],
  );
  await db.run("UPDATE items SET build_queued_at = 5 WHERE id = 'item-m9'", []);
  await db.run("INSERT INTO item_events (id, item_id, at, kind, detail_json) VALUES ('ev-m9', 'item-m9', 1, 'note', '{}')", []);
  await db.run(
    `INSERT INTO runs (id, item_id, project_id, attempt, status, stage, branch, pr_number, pr_url, budget_usd)
     VALUES ('run-m9', 'item-m9', 'proj-m9', 1, 'pr_open', 'pr', 'phil/m9', 7, 'https://github.com/acme/m9/pull/7', 4)`,
    [],
  );
  await db.run(
    `INSERT INTO runs (id, item_id, project_id, attempt, status, stage, branch, budget_usd)
     VALUES ('run-m9b', 'item-m9', 'proj-m9', 2, 'failed', 'build', 'phil/m9b', 4)`,
    [],
  );
  await db.run("INSERT INTO run_events (run_id, item_id, at, kind, text) VALUES ('run-m9', 'item-m9', 11, 'note', 'hello')", []);
  await run(migration("0009"));

  const item = await db.first<Record<string, unknown>>("SELECT * FROM items WHERE id = 'item-m9'", []);
  expect(item).toMatchObject({ title: "A ticket", state: "pr_open", cost_usd: 0.5, build_queued_at: 5, created_at: 10, updated_at: 20, ticket_status_before: null, last_written_status: null });
  await db.run("UPDATE items SET state = 'merged' WHERE id = 'item-m9'", []);
  await expect(db.run("UPDATE items SET state = 'other' WHERE id = 'item-m9'", [])).rejects.toThrow();

  // A PR opened before ticket sync is `legacy`, with when sync started: a close GitHub dates before then is
  // recorded without telling the ticket.
  const runs = await db.all<Record<string, unknown>>("SELECT id, pr_number, pr_state, pr_closed_at, pr_sync_from FROM runs ORDER BY attempt", []);
  expect(runs).toEqual([
    { id: "run-m9", pr_number: 7, pr_state: "legacy", pr_closed_at: null, pr_sync_from: expect.any(Number) },
    { id: "run-m9b", pr_number: null, pr_state: null, pr_closed_at: null, pr_sync_from: null },
  ]);
  expect(Math.abs((runs[0].pr_sync_from as number) - Date.now())).toBeLessThan(60_000);
  expect(await db.all("SELECT kind FROM item_events WHERE item_id = 'item-m9'", [])).toEqual([{ kind: "note" }]);
  expect(await db.all("SELECT text FROM run_events WHERE run_id = 'run-m9'", [])).toEqual([{ text: "hello" }]);

  const indexes = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('items_by_project', 'ticket_updates_due', 'ticket_updates_by_ticket', 'ticket_updates_by_item') ORDER BY name",
    [],
  );
  expect(indexes.map((i) => i.name)).toEqual(["items_by_project", "ticket_updates_by_item", "ticket_updates_by_ticket", "ticket_updates_due"]);
});

test("0010 adds the project UI fields and backfills merged_at", async () => {
  // Back to before 0010: its columns dropped (items was rebuilt by the 0009 test above, so it may already lack
  // merged_at), with a project, a merged item and an open one. Then 0010 again.
  for (const column of ["icon", "description", "links_json", "archived_at"]) {
    await env.DB.prepare(`ALTER TABLE projects DROP COLUMN ${column}`).run();
  }
  const mergedAt = await db.first("SELECT name FROM pragma_table_info('items') WHERE name = 'merged_at'", []);
  if (mergedAt) await env.DB.prepare("ALTER TABLE items DROP COLUMN merged_at").run();
  await db.run(
    `INSERT INTO projects (id, name, source_kind, source_ref, repo, status, created_at, updated_at)
     VALUES ('proj-m10', 'p', 'github', 'acme/m10', 'acme/m10', 'active', 1, 1)`,
    [],
  );
  for (const [id, state, n] of [["item-m10a", "merged", 1], ["item-m10b", "pr_open", 2]] as const) {
    await db.run(
      `INSERT INTO items (id, project_id, source_kind, external_id, external_key, external_url, title, state, thread_id, cost_usd, created_at, updated_at)
       VALUES (?, 'proj-m10', 'github', ?, ?, 'https://github.com/acme/m10/issues/1', 'A ticket', ?, ?, 0, 10, 1234)`,
      [id, String(n), `#${n}`, state, `item:${id}`],
    );
  }
  await run(migration("0010"));

  const project = await db.first<Record<string, unknown>>("SELECT * FROM projects WHERE id = 'proj-m10'", []);
  expect(project).toMatchObject({ icon: "pebble", description: "", links_json: "[]", archived_at: null });
  await expect(db.run("UPDATE projects SET icon = 'square' WHERE id = 'proj-m10'", [])).rejects.toThrow();
  await db.run("UPDATE projects SET icon = 'wave' WHERE id = 'proj-m10'", []);
  expect(await db.first("SELECT merged_at FROM items WHERE id = 'item-m10a'", [])).toEqual({ merged_at: 1234 });
  expect(await db.first("SELECT merged_at FROM items WHERE id = 'item-m10b'", [])).toEqual({ merged_at: null });
});

test("0011 adds chat_attachments and runs.kind, and lets chat_changes take the PR kinds", async () => {
  // Back to before 0011: the table gone, runs.kind dropped (the 0009 test above may have rebuilt runs without it),
  // chat_changes as 0004 left it with a row. Then 0011 again.
  await env.DB.prepare("DROP TABLE IF EXISTS chat_attachments").run();
  const kind = await db.first("SELECT name FROM pragma_table_info('runs') WHERE name = 'kind'", []);
  if (kind) await env.DB.prepare("ALTER TABLE runs DROP COLUMN kind").run();
  await db.run(
    `INSERT INTO projects (id, name, source_kind, source_ref, repo, status, created_at, updated_at)
     VALUES ('proj-m11', 'p', 'github', 'acme/m11', 'acme/m11', 'active', 1, 1)`,
    [],
  );
  await db.run(
    `INSERT INTO runs (id, item_id, project_id, attempt, status, stage, branch, budget_usd)
     VALUES ('run-m11', 'item-m11', 'proj-m11', 1, 'failed', 'build', 'phil/m11', 4)`,
    [],
  );
  await db.run(
    `INSERT INTO chat_changes (id, chat_id, seq, kind, external_id, external_key, url, title, field, from_value, to_value,
                               changes_json, status, error, created_at, claimed_at, applied_at)
     VALUES ('row-m11', 'chat-m11', 1, 'update', 'issue-1', 'HHA-1', 'https://example.test/1', 'A ticket', 'priority', 'Low', 'High',
             '{"priority":2}', 'applying', NULL, 100, 150, NULL)`,
    [],
  );
  await run(migration("0011"));

  // The table has the columns the spec lists.
  const columns = await db.all<{ name: string }>("SELECT name FROM pragma_table_info('chat_attachments') ORDER BY cid", []);
  expect(columns.map((c) => c.name)).toEqual([
    "id", "project_id", "chat_id", "name", "kind", "mime", "size", "lines", "r2_key", "created_at", "sent_at",
  ]);
  await db.run(
    `INSERT INTO chat_attachments (id, project_id, chat_id, name, kind, mime, size, lines, r2_key, created_at, sent_at)
     VALUES ('att-m11', 'proj-m11', NULL, 'notes.txt', 'text', 'text/plain', 10, 2, 'proj-m11/att-m11', 5, NULL)`,
    [],
  );
  await expect(
    db.run(
      `INSERT INTO chat_attachments (id, project_id, name, kind, mime, size, r2_key, created_at)
       VALUES ('att-bad', 'proj-m11', 'a.bin', 'binary', 'application/octet-stream', 1, 'k', 1)`,
      [],
    ),
  ).rejects.toThrow();
  const indexes = await db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('chat_attachments_by_chat', 'chat_attachments_by_unsent', 'chat_changes_chat') ORDER BY name",
    [],
  );
  expect(indexes.map((i) => i.name)).toEqual(["chat_attachments_by_chat", "chat_attachments_by_unsent", "chat_changes_chat"]);

  // Existing runs are builds; the kind is checked.
  expect(await db.first("SELECT kind FROM runs WHERE id = 'run-m11'", [])).toEqual({ kind: "build" });
  await db.run("UPDATE runs SET kind = 'revision' WHERE id = 'run-m11'", []);
  await expect(db.run("UPDATE runs SET kind = 'other' WHERE id = 'run-m11'", [])).rejects.toThrow();

  // chat_changes keeps its rows and takes the two new kinds, and still refuses others.
  expect(await db.first<Record<string, unknown>>("SELECT * FROM chat_changes WHERE id = 'row-m11'", [])).toMatchObject({
    chat_id: "chat-m11", seq: 1, kind: "update", external_key: "HHA-1", url: "https://example.test/1", status: "applying", claimed_at: 150,
    changes_json: '{"priority":2}',
  });
  for (const [i, kind] of ["rerun_checks", "revise_pr", "pick_up"].entries()) {
    await db.run(
      `INSERT INTO chat_changes (id, chat_id, seq, kind, external_id, external_key, title, field, to_value, changes_json, status, created_at)
       VALUES (?, 'chat-m11', ?, ?, 'issue-1', 'HHA-1', 'A ticket', 'CI', 'rerun failed', '{}', 'pending', 100)`,
      [`row-m11-${i}`, i + 2, kind],
    );
  }
  await expect(db.run("UPDATE chat_changes SET kind = 'other' WHERE id = 'row-m11'", [])).rejects.toThrow();
});
