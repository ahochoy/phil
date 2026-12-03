import type { Database } from "better-sqlite3";
import type { SqlDb } from "../src/db/sql";

// Node-only adapter: lets the D1 saver run against better-sqlite3 in tests. Never imported from src/.
export function betterSqliteSql(db: Database): SqlDb {
  return {
    async all<T>(sql: string, params: unknown[]): Promise<T[]> {
      return db.prepare(sql).all(...(params as never[])) as T[];
    },
    async first<T>(sql: string, params: unknown[]): Promise<T | null> {
      return (db.prepare(sql).get(...(params as never[])) as T | undefined) ?? null;
    },
    async run(sql: string, params: unknown[]): Promise<number> {
      return db.prepare(sql).run(...(params as never[])).changes;
    },
    async batch(statements: { sql: string; params: unknown[] }[]): Promise<void> {
      db.transaction(() => {
        for (const s of statements) db.prepare(s.sql).run(...(s.params as never[]));
      })();
    },
  };
}
