// Live eval of triage and readiness against real models, through AI Gateway. Not part of `npm test`.
//
//   OPENROUTER_API_KEY=… AI_GATEWAY_TOKEN=… CF_ACCOUNT_ID=… AI_GATEWAY_ID=… npm run eval -w worker -- --live
//
// Optional: TRIAGE_MODEL and READINESS_MODEL override the default models, to compare them.
// Credentials come only from the environment and are never printed. Each case runs triage, then
// readiness on the path triage chose, as the intake graph does.
import type { LedgerPort } from "../src/budget/ledger";
import { loadProjectContext } from "../src/context";
import type { Project, Step } from "../src/db/repo";
import type { SqlDb } from "../src/db/sql";
import type { Env } from "../src/env";
import { readiness, triage, type JudgeDeps, type Readiness, type Triage } from "../src/judge/judge";
import type { Ticket, TicketComment } from "../src/tickets/types";
import fixtures from "./readiness-fixtures.json";

declare const process: { argv: string[]; env: Record<string, string | undefined>; exitCode?: number };

type Case = {
  id: string;
  kind: string;
  // A fixture comment may leave out `trusted`; it then counts as from the ticket's people.
  ticket: { title: string; body: string; comments: Array<Omit<TicketComment, "trusted"> & { trusted?: boolean }> };
  expected: { path: Triage["path"]; ready: boolean };
  reason: string;
};

const SECRETS = ["OPENROUTER_API_KEY", "AI_GATEWAY_TOKEN"] as const;
const REQUIRED = [...SECRETS, "CF_ACCOUNT_ID", "AI_GATEWAY_ID"] as const;

function secret(name: string): SecretsStoreSecret {
  return { get: async () => process.env[name] ?? "" } as unknown as SecretsStoreSecret;
}

// Error messages are printed, so scrub any credential value that might appear in one.
function redact(text: string): string {
  let out = text;
  for (const name of SECRETS) {
    const value = process.env[name];
    if (value) out = out.split(value).join("[redacted]");
  }
  return out;
}

// Stands in for D1: model_calls inserts are only summed for the cost line. recordModelCall's insert
// binds cost_usd as its 10th parameter.
function costCounter(): SqlDb & { costUsd: number; calls: number } {
  return {
    costUsd: 0,
    calls: 0,
    async all<T>(): Promise<T[]> {
      return [];
    },
    async first<T>(): Promise<T | null> {
      return null;
    },
    async run(): Promise<number> {
      return 0;
    },
    async batch(statements) {
      for (const s of statements) {
        if (!s.sql.includes("INSERT INTO model_calls")) continue;
        this.calls += 1;
        this.costUsd += Number(s.params[9]) || 0;
      }
    },
  };
}

// Stands in for the factory budget's Ledger, which lives in the Worker: the eval approves every call
// (its own cost line is the record) and touches no factory spend.
const evalLedger: LedgerPort = {
  reserve: async () => ({ ok: true, id: "eval" }),
  settle: async () => undefined,
  release: async () => undefined,
  canStart: async () => ({ ok: true }),
  status: async () => {
    throw new Error("the eval has no factory budget");
  },
};

function cell(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
}

async function main(): Promise<void> {
  if (!process.argv.includes("--live")) {
    console.error("Refusing to run: this eval calls real models and costs money. Pass --live to run it.");
    process.exitCode = 2;
    return;
  }
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`Missing environment variables: ${missing.join(", ")}`);
    process.exitCode = 2;
    return;
  }

  const env = {
    OPENROUTER_KEY: secret("OPENROUTER_API_KEY"),
    AI_GATEWAY_TOKEN: secret("AI_GATEWAY_TOKEN"),
    ACCOUNT_ID: process.env.CF_ACCOUNT_ID,
    AI_GATEWAY_ID: process.env.AI_GATEWAY_ID,
  } as unknown as Env;
  const models: Partial<Record<Step, string>> = {};
  if (process.env.TRIAGE_MODEL) models.triage = process.env.TRIAGE_MODEL;
  if (process.env.READINESS_MODEL) models.readiness = process.env.READINESS_MODEL;
  const project: Project = {
    id: "eval",
    name: "Brewly (eval)",
    sourceKind: "github",
    sourceRef: "brewly/shop",
    repo: "brewly/shop",
    status: "active",
    icon: "pebble",
    description: "",
    links: [],
    archivedAt: null,
    ...fixtures.project,
    settings: { models },
  };
  const ctx = await loadProjectContext(project);
  const db = costCounter();

  const cases = fixtures.cases as Case[];
  type Row = { c: Case; triage?: Triage; readiness?: Readiness; error?: string };
  const rows: Row[] = [];
  for (const c of cases) {
    const ticket: Ticket = {
      externalId: c.id,
      externalKey: c.id,
      url: "",
      title: c.ticket.title,
      body: c.ticket.body,
      labels: ["phil"],
      state: "open",
      author: "unknown",
      comments: c.ticket.comments.map((comment) => ({ ...comment, trusted: comment.trusted ?? true })),
      planning: { status: null, priority: null, estimate: null, dueDate: null, project: null, milestone: null, cycle: null, updatedAt: "" },
    };
    const deps: JudgeDeps = { env, db, project, tag: { item: `eval:${c.id}` }, ledger: evalLedger };
    const row: Row = { c };
    try {
      row.triage = await triage(deps, ticket, ctx);
      row.readiness = await readiness(deps, ticket, ctx, row.triage.path);
    } catch (error) {
      row.error = redact(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
    rows.push(row);
  }

  const header = `${cell("case", 34)} ${cell("kind", 20)} ${cell("path (want/got)", 22)} ${cell("ready (want/got)", 18)} result`;
  console.log(header);
  console.log("-".repeat(header.length));
  let pathOk = 0;
  let readyOk = 0;
  let falseReady = 0;
  for (const { c, triage: t, readiness: r, error } of rows) {
    const pathPass = t?.path === c.expected.path;
    const readyPass = r?.ready === c.expected.ready;
    if (pathPass) pathOk += 1;
    if (readyPass) readyOk += 1;
    if (r?.ready === true && !c.expected.ready) falseReady += 1;
    const result = error ? "ERROR" : readyPass && pathPass ? "pass" : readyPass ? "pass (path differs)" : "FAIL";
    console.log(
      `${cell(c.id, 34)} ${cell(c.kind, 20)} ${cell(`${c.expected.path}/${t?.path ?? "-"}`, 22)} ` +
        `${cell(`${c.expected.ready}/${r?.ready ?? "-"}`, 18)} ${result}`,
    );
  }

  // Details for every case that missed, so a prompt change can be judged from the output alone.
  for (const { c, triage: t, readiness: r, error } of rows) {
    if (!error && t?.path === c.expected.path && r?.ready === c.expected.ready) continue;
    console.log(`\n${c.id}: expected ${c.expected.path}, ready=${c.expected.ready}. ${c.reason}`);
    if (error) console.log(`  error: ${error}`);
    if (t) console.log(`  triage reasons: ${t.reasons.join(" | ")}`);
    if (r) {
      console.log(`  missing: ${r.missing.join(" | ") || "(none)"}`);
      for (const q of r.questions) console.log(`  question: ${q}`);
    }
  }

  console.log(
    `\nReadiness ${readyOk}/${rows.length}, path ${pathOk}/${rows.length}, ` +
      `judged ready but shouldn't be: ${falseReady}. ${db.calls} model calls, $${db.costUsd.toFixed(4)}.`,
  );
  if (readyOk < rows.length) process.exitCode = 1;
}

await main();
