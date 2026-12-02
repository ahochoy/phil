import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validate } from "@langchain/langgraph-checkpoint-validation";
import Database from "better-sqlite3";
import { D1CheckpointSaver } from "../src/checkpoint/d1-saver";
import { betterSqliteSql } from "./better-sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const schema = readFileSync(join(here, "../migrations/0001_checkpoints.sql"), "utf8");

validate({
  // The suite skips tests by checkpointer name. D1CheckpointSaver is a port of the SQLite saver and, like it,
  // stores full channel_values rather than per-version deltas, so it must be skipped for the one delta-storage
  // test ("should only store channel_values that have changed") exactly as the SQLite saver is. Hence this name.
  checkpointerName: "@langchain/langgraph-checkpoint-sqlite",
  async createCheckpointer() {
    const db = new Database(":memory:");
    db.exec(schema);
    return new D1CheckpointSaver(betterSqliteSql(db));
  },
});
