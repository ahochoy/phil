import type { RunnableConfig } from "@langchain/core/runnables";
import {
  BaseCheckpointSaver,
  TASKS,
  WRITES_IDX_MAP,
  compareWritesSortKeys,
  copyCheckpoint,
  maxChannelVersion,
  writesSortKey,
} from "@langchain/langgraph-checkpoint";
import type {
  ChannelVersions,
  Checkpoint,
  CheckpointListOptions,
  CheckpointMetadata,
  CheckpointTuple,
  PendingWrite,
  SerializerProtocol,
} from "@langchain/langgraph-checkpoint";
import type { SqlDb } from "../db/sql";

// Ported from @langchain/langgraph-checkpoint-sqlite (SqliteSaver): same schema, same queries,
// same ordering rules. Differences: it runs over the async SqlDb (D1 in production), the schema
// lives in migrations/0001_checkpoints.sql instead of setup(), and put/putWrites/deleteThread
// write through batch() so each is atomic.

interface PendingWriteColumn {
  task_id: string;
  channel: string;
  type: string | null;
  value: string | null;
  task_path: string | null;
  idx: number | null;
}

interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  type: string | null;
  checkpoint: unknown;
  metadata: unknown;
  pending_writes: string;
}

// Sort in JS, not SQL, so the order never depends on a database collation and always matches live
// execution (see writesSortKey in @langchain/langgraph-checkpoint).
function sortPendingWriteColumns(columns: PendingWriteColumn[]): PendingWriteColumn[] {
  const keyed = columns.map((column) => ({
    key: writesSortKey(column.task_path ?? "", column.task_id, column.idx ?? 0),
    column,
  }));
  keyed.sort((a, b) => compareWritesSortKeys(a.key, b.key));
  return keyed.map(({ column }) => column);
}

// better-sqlite3 returns BLOBs as Buffer; D1 returns them as number[] (or ArrayBuffer in some paths).
function toSerialized(value: unknown): string | Uint8Array {
  if (typeof value === "string" || value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  throw new Error(`Unsupported serialized checkpoint column: ${typeof value}`);
}

const SELECT_CHECKPOINTS = `
  SELECT
    thread_id,
    checkpoint_ns,
    checkpoint_id,
    parent_checkpoint_id,
    type,
    checkpoint,
    metadata,
    (
      SELECT
        json_group_array(
          json_object(
            'task_id', pw.task_id,
            'channel', pw.channel,
            'type', pw.type,
            'value', CAST(pw.value AS TEXT),
            'task_path', pw.task_path,
            'idx', pw.idx
          )
        )
      FROM writes as pw
      WHERE pw.thread_id = checkpoints.thread_id
        AND pw.checkpoint_ns = checkpoints.checkpoint_ns
        AND pw.checkpoint_id = checkpoints.checkpoint_id
    ) as pending_writes
  FROM checkpoints`;

export class D1CheckpointSaver extends BaseCheckpointSaver {
  constructor(
    private readonly db: SqlDb,
    serde?: SerializerProtocol,
  ) {
    super(serde);
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const { thread_id, checkpoint_ns = "", checkpoint_id } = config.configurable ?? {};
    const args: unknown[] = [thread_id, checkpoint_ns];
    if (checkpoint_id) args.push(checkpoint_id);
    const row = await this.db.first<CheckpointRow>(
      `${SELECT_CHECKPOINTS}
  WHERE thread_id = ? AND checkpoint_ns = ? ${checkpoint_id ? "AND checkpoint_id = ?" : "ORDER BY checkpoint_id DESC LIMIT 1"}`,
      args,
    );
    if (row === null) return undefined;

    let finalConfig = config;
    if (!checkpoint_id) {
      finalConfig = {
        configurable: { thread_id: row.thread_id, checkpoint_ns, checkpoint_id: row.checkpoint_id },
      };
    }
    if (finalConfig.configurable?.thread_id === undefined || finalConfig.configurable?.checkpoint_id === undefined) {
      throw new Error("Missing thread_id or checkpoint_id");
    }
    return this.rowToTuple(row, finalConfig, checkpoint_ns);
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    const { limit, before, filter } = options ?? {};
    const thread_id = config.configurable?.thread_id;
    const checkpoint_ns = config.configurable?.checkpoint_ns;

    let sql = `${SELECT_CHECKPOINTS}\n`;
    const whereClause: string[] = [];
    if (thread_id) whereClause.push("thread_id = ?");
    if (checkpoint_ns !== undefined && checkpoint_ns !== null) whereClause.push("checkpoint_ns = ?");
    if (before?.configurable?.checkpoint_id !== undefined) whereClause.push("checkpoint_id < ?");
    const sanitizedFilter = Object.fromEntries(Object.entries(filter ?? {}).filter(([, value]) => value !== undefined));
    whereClause.push(...Object.keys(sanitizedFilter).map(() => `jsonb(CAST(metadata AS TEXT))->? = ?`));
    if (whereClause.length > 0) sql += `WHERE\n  ${whereClause.join(" AND\n  ")}\n`;
    sql += "\nORDER BY checkpoint_id DESC";
    if (limit) sql += ` LIMIT ${parseInt(String(limit), 10)}`;

    const args = [
      thread_id,
      checkpoint_ns,
      before?.configurable?.checkpoint_id,
      ...Object.entries(sanitizedFilter).flatMap(([key, value]) => [`$.${key}`, JSON.stringify(value)]),
    ].filter((value) => value !== undefined && value !== null);

    const rows = await this.db.all<CheckpointRow>(sql, args);
    for (const row of rows) {
      yield await this.rowToTuple(
        row,
        { configurable: { thread_id: row.thread_id, checkpoint_ns: row.checkpoint_ns, checkpoint_id: row.checkpoint_id } },
        row.checkpoint_ns,
      );
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions?: ChannelVersions,
  ): Promise<RunnableConfig> {
    if (!config.configurable) throw new Error("Empty configuration supplied.");
    const thread_id = config.configurable?.thread_id;
    const checkpoint_ns = config.configurable?.checkpoint_ns ?? "";
    const parent_checkpoint_id = config.configurable?.checkpoint_id;
    if (!thread_id) throw new Error(`Missing "thread_id" field in passed "config.configurable".`);

    const preparedCheckpoint = copyCheckpoint(checkpoint);
    const [[type1, serializedCheckpoint], [type2, serializedMetadata]] = await Promise.all([
      this.serde.dumpsTyped(preparedCheckpoint),
      this.serde.dumpsTyped(metadata),
    ]);
    if (type1 !== type2) throw new Error("Failed to serialized checkpoint and metadata to the same type.");

    // A single statement is atomic on its own.
    await this.db.run(
      `INSERT OR REPLACE INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [thread_id, checkpoint_ns, checkpoint.id, parent_checkpoint_id ?? null, type1, serializedCheckpoint, serializedMetadata],
    );
    return { configurable: { thread_id, checkpoint_ns, checkpoint_id: checkpoint.id } };
  }

  async putWrites(config: RunnableConfig, writes: PendingWrite[], taskId: string, taskPath?: string): Promise<void> {
    if (!config.configurable) throw new Error("Empty configuration supplied.");
    if (!config.configurable?.thread_id) throw new Error("Missing thread_id field in config.configurable.");
    if (!config.configurable?.checkpoint_id) throw new Error("Missing checkpoint_id field in config.configurable.");

    // Special channels (errors, interrupts, resumes) are overwritten; ordinary writes keep the first.
    const conflict = writes.every(([channel]) => channel in WRITES_IDX_MAP) ? "OR REPLACE" : "OR IGNORE";
    const sql = `INSERT ${conflict} INTO writes
      (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, idx, channel, type, value)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

    const statements = await Promise.all(
      writes.map(async (write, idx) => {
        const [type, serializedWrite] = await this.serde.dumpsTyped(write[1]);
        return {
          sql,
          params: [
            config.configurable?.thread_id,
            config.configurable?.checkpoint_ns ?? "",
            config.configurable?.checkpoint_id,
            taskId,
            taskPath ?? "",
            WRITES_IDX_MAP[write[0]] ?? idx,
            write[0],
            type,
            serializedWrite,
          ],
        };
      }),
    );
    await this.db.batch(statements);
  }

  async deleteThread(threadId: string): Promise<void> {
    await this.db.batch([
      { sql: `DELETE FROM checkpoints WHERE thread_id = ?`, params: [threadId] },
      { sql: `DELETE FROM writes WHERE thread_id = ?`, params: [threadId] },
    ]);
  }

  private async rowToTuple(row: CheckpointRow, config: RunnableConfig, checkpoint_ns: string): Promise<CheckpointTuple> {
    const pendingWrites = await Promise.all(
      sortPendingWriteColumns(JSON.parse(row.pending_writes) as PendingWriteColumn[]).map(
        async (write) =>
          [write.task_id, write.channel, await this.serde.loadsTyped(write.type ?? "json", write.value ?? "")] as [
            string,
            string,
            unknown,
          ],
      ),
    );
    const checkpoint = (await this.serde.loadsTyped(row.type ?? "json", toSerialized(row.checkpoint))) as Checkpoint;
    if (checkpoint.v < 4 && row.parent_checkpoint_id != null) {
      await this.migratePendingSends(checkpoint, row.thread_id, row.parent_checkpoint_id);
    }
    return {
      config,
      checkpoint,
      metadata: (await this.serde.loadsTyped(row.type ?? "json", toSerialized(row.metadata))) as CheckpointMetadata,
      parentConfig: row.parent_checkpoint_id
        ? { configurable: { thread_id: row.thread_id, checkpoint_ns, checkpoint_id: row.parent_checkpoint_id } }
        : undefined,
      pendingWrites,
    };
  }

  // Checkpoints older than v4 kept pending sends in the parent's writes; fold them into the checkpoint.
  private async migratePendingSends(checkpoint: Checkpoint, threadId: string, parentCheckpointId: string): Promise<void> {
    const row = await this.db.first<{ pending_sends: string }>(
      `SELECT
            checkpoint_id,
            json_group_array(
              json_object(
                'type', ps.type,
                'value', CAST(ps.value AS TEXT)
              )
            ) as pending_sends
          FROM writes as ps
          WHERE ps.thread_id = ?
            AND ps.checkpoint_id = ?
            AND ps.channel = '${TASKS}'
          ORDER BY ps.idx`,
      [threadId, parentCheckpointId],
    );
    const pending = JSON.parse(row?.pending_sends ?? "[]") as { type: string; value: string }[];
    const mutableCheckpoint = checkpoint as { channel_values?: Record<string, unknown>; channel_versions: Record<string, number | string> };
    mutableCheckpoint.channel_values ??= {};
    mutableCheckpoint.channel_values[TASKS] = await Promise.all(pending.map(({ type, value }) => this.serde.loadsTyped(type, value)));
    mutableCheckpoint.channel_versions[TASKS] =
      Object.keys(checkpoint.channel_versions).length > 0
        ? maxChannelVersion(...Object.values(checkpoint.channel_versions))
        : this.getNextVersion(undefined);
  }
}
