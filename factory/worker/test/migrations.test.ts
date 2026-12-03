import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, test } from "vitest";
import { d1Sql } from "../src/db/sql";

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
