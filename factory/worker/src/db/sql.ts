// Minimal async SQL surface. The D1 checkpoint saver is written against this so the same SQL
// runs on D1 in production and on better-sqlite3 in Node tests (LangChain's validation suite).
export interface SqlDb {
  all<T>(sql: string, params: unknown[]): Promise<T[]>;
  first<T>(sql: string, params: unknown[]): Promise<T | null>;
  // Resolves to the number of rows the statement changed.
  run(sql: string, params: unknown[]): Promise<number>;
  // Runs every statement in one transaction: all apply or none do.
  batch(statements: { sql: string; params: unknown[] }[]): Promise<void>;
}

// D1 rejects `undefined` bindings and wants ArrayBuffer (not a view) for BLOBs.
function bindable(value: unknown): unknown {
  if (value === undefined) return null;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return value;
}

export function d1Sql(db: D1Database): SqlDb {
  const prepare = (sql: string, params: unknown[]) => db.prepare(sql).bind(...params.map(bindable));
  return {
    async all<T>(sql: string, params: unknown[]): Promise<T[]> {
      const { results } = await prepare(sql, params).all<T>();
      return results;
    },
    async first<T>(sql: string, params: unknown[]): Promise<T | null> {
      return prepare(sql, params).first<T>();
    },
    async run(sql: string, params: unknown[]): Promise<number> {
      const { meta } = await prepare(sql, params).run();
      return meta.changes;
    },
    async batch(statements: { sql: string; params: unknown[] }[]): Promise<void> {
      if (statements.length === 0) return;
      await db.batch(statements.map((s) => prepare(s.sql, s.params)));
    },
  };
}
