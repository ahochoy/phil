// The JSON API behind Cloudflare Access (index.ts checks the token first). Every error is `{error}`,
// with a short message and never a stack or a secret.
//
//   GET   /api/projects                 → 200 {projects}
//   POST  /api/projects                 → 201 {project}; 409 on an overlapping source
//   PATCH /api/projects/:id             → 200 {project}; status goes through the agent's setPaused; `archived`
//                                         pauses the project too, 409 while items are being worked on
//   GET   /api/projects/:id/items       → 200 {items}, each with needsAttention (repo.ts, NeedsAttention)
//   GET   /api/projects/:id/ticket-sync → 200 {statuses, settings, saved}: the team's statuses and the mapping in
//                                         use; 502 {error} when the statuses can't be read
//   POST  /api/projects/:id/chats       → 201 {chat}
//   POST  /api/projects/:id/attachments → 201 {attachment}; the raw file as the body, its name URL-encoded in
//                                         X-Filename; 413 too large, 415 neither text nor a PNG, JPEG, GIF or WebP
//   GET   /api/attachments/:id          → the file (text as text/plain, never HTML); 404 if unknown or archived
//   GET   /api/projects/:id/chat        → 101, the chat WebSocket, handled by the project's ProjectAgent
//                                         and each item's latest `run` summary (null if never built)
//   GET   /api/items/:id[?after=<id>]   → 200 {item (with needsAttention), events, modelCalls, run, feed, runs};
//                                         feed is the latest run's lines (the latest 500, or the next 500 after `after`)
//   GET   /api/items/:id/ticket-statuses → 200 {statuses, defaultStatusId}, for the Stop dialog; 502 {error} when unreadable
//   POST  /api/items/:id/<verb>         → 200 {ok}; verb is start | stop | answer | nudge | retry | budget;
//                                         409 {error: reason} when the build can't take it, 502 when it can't be reached.
//                                         stop takes {reason, statusId (or null), keepInQueue}
//   GET|PUT /api/settings/budget, GET|PUT /api/settings/notifications, POST /api/settings/notifications/test,
//   GET /api/notifications?limit=N, GET /api/spend    → budget/api.ts
import { z } from "zod";
import { handleBudgetApi } from "./budget/api";
import type { BuildResult } from "./builds";
import { sanitizeName, storeAttachment } from "./chat/attachments";
import {
  type Item,
  ICON_NAMES,
  type Project,
  SourceOverlapError,
  WORKING_STATES,
  createChat,
  createProject,
  getAttachment,
  getItem,
  getProject,
  isHttpUrl,
  itemAttention,
  listEvents,
  listItems,
  listItemsWithAttention,
  listModelCalls,
  listProjects,
  listRunEvents,
  listRuns,
  updateProject,
} from "./db/repo";
import { d1Sql } from "./db/sql";
import { failedUpdatesOf, syncStateOf } from "./db/ticket-updates";
import type { Env } from "./env";
import { describeError } from "./model/client";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// owner/repo, as GitHub allows them; "." and ".." aren't repositories.
const GITHUB_REPO = /^[A-Za-z0-9-]{1,39}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;
const MAX_BODY_BYTES = 1_000_000;
const MAX_MD_CHARS = 100_000;

export function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

export const errorResponse = (status: number, error: string) => json(status, { error });

// ---------- validation ----------

const Step = z.enum(["converse", "readiness", "triage", "classify_mention", "match_ticket", "plan", "build", "review", "review_strong"]);
const StatusId = z.string().trim().min(1).max(200);
const TicketSync = z.strictObject({
  building: StatusId.nullable(),
  prOpened: StatusId.nullable(),
  prMerged: StatusId.nullable(),
  onFailure: z.strictObject({ status: z.enum(["keep", "previous"]), label: z.boolean(), comment: z.boolean() }),
});
const Settings = z.strictObject({
  models: z.partialRecord(Step, z.string().trim().min(1).max(200)).optional(),
  trace: z.boolean().optional(),
  logPayloads: z.boolean().optional(),
  actionMode: z.enum(["cautious", "trusted"]).optional(),
  buildBudgetUsd: z.number().positive().max(1000).optional(),
  registries: z.array(z.enum(["npm", "pypi", "crates", "go", "rubygems"])).max(5).optional(),
  ticketSync: TicketSync.optional(),
});
const Markdown = z.string().max(MAX_MD_CHARS);
const fields = {
  name: z.string().trim().min(1).max(200),
  sourceKind: z.enum(["github", "linear"]),
  sourceRef: z.string(),
  repo: z.string().regex(GITHUB_REPO, "repo must be owner/repo"),
  status: z.enum(["active", "paused"]),
  specMd: Markdown,
  contextMd: Markdown,
  policyMd: Markdown,
  settings: Settings,
  icon: z.enum(ICON_NAMES),
  description: z.string().max(2000),
  links: z
    .array(
      z.strictObject({
        name: z.string().trim().min(1).max(100),
        url: z.string().url().max(2000).refine(isHttpUrl, "a link must be an http or https URL"),
      }),
    )
    .max(20),
};

const CreateProject = z.strictObject({
  ...fields,
  sourceParentRef: z.string().optional(),
  status: fields.status.default("active"),
  specMd: Markdown.default(""),
  contextMd: Markdown.default(""),
  policyMd: Markdown.default(""),
  settings: Settings.default({}),
  icon: fields.icon.default("pebble"),
  description: fields.description.default(""),
  links: fields.links.default([]),
});

const PatchProject = z.strictObject({
  name: fields.name.optional(),
  sourceKind: fields.sourceKind.optional(),
  sourceRef: fields.sourceRef.optional(),
  sourceParentRef: z.string().nullable().optional(),
  repo: fields.repo.optional(),
  status: fields.status.optional(),
  specMd: Markdown.optional(),
  contextMd: Markdown.optional(),
  policyMd: Markdown.optional(),
  settings: Settings.optional(),
  icon: fields.icon.optional(),
  description: fields.description.optional(),
  links: fields.links.optional(),
  archived: z.boolean().optional(),
});

/** The source rules: GitHub is `owner/repo` with no parent; Linear refs are UUIDs (a project's parent is its team). */
function sourceError(kind: Project["sourceKind"], ref: string, parentRef: string | undefined): string | null {
  if (kind === "github") {
    if (!GITHUB_REPO.test(ref)) return "a GitHub sourceRef must be owner/repo";
    if (parentRef !== undefined) return "a GitHub source has no sourceParentRef";
    return null;
  }
  if (!UUID.test(ref)) return "a Linear sourceRef must be a team or project ID (UUID)";
  if (parentRef !== undefined && !UUID.test(parentRef)) return "a Linear sourceParentRef must be a team ID (UUID)";
  return null;
}

export class BadRequest extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

// A JSON body must say so. A cross-site form can only send text/plain, urlencoded or multipart without
// a CORS preflight, so this also backs up the Origin check.
export async function readBody(request: Request): Promise<unknown> {
  const mediaType = request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") throw new BadRequest("Content-Type must be application/json", 415);
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new BadRequest("request body too large");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BadRequest("invalid JSON body");
  }
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue.path.length ? `${issue.path.join(".")}: ` : "";
    throw new BadRequest(`${where}${issue.message}`);
  }
  return result.data;
}

// ---------- routes ----------

/** Handles /api/*. The caller has already checked Access. */
export async function handleApi(request: Request, env: Env): Promise<Response> {
  try {
    return await route(request, env);
  } catch (err) {
    if (err instanceof BadRequest) return errorResponse(err.status, err.message);
    throw err;
  }
}

async function route(request: Request, env: Env): Promise<Response> {
  const db = d1Sql(env.DB);
  const segments = new URL(request.url).pathname.split("/").filter(Boolean).slice(1); // drop "api"
  const method = request.method;
  const allow = (...methods: string[]) => (methods.includes(method) ? null : errorResponse(405, "method not allowed"));

  // /api/projects
  if (segments.length === 1 && segments[0] === "projects") {
    const refused = allow("GET", "POST");
    if (refused) return refused;
    if (method === "GET") return json(200, { projects: await listProjects(db) });
    const input = parse(CreateProject, await readBody(request));
    const problem = sourceError(input.sourceKind, input.sourceRef, input.sourceParentRef);
    if (problem) return errorResponse(400, problem);
    try {
      return json(201, { project: await createProject(db, input) });
    } catch (err) {
      if (err instanceof SourceOverlapError) return errorResponse(409, "another project already covers this source");
      throw err;
    }
  }

  // /api/projects/:id[/items|/chats|/chat]
  if (segments[0] === "projects" && segments.length <= 3) {
    const id = segments[1];
    if (!UUID.test(id)) return errorResponse(404, "project not found");
    const sub = segments[2];
    if (sub === undefined) {
      const refused = allow("PATCH");
      return refused ?? patchProject(request, env, id);
    }
    if (sub === "items") {
      const refused = allow("GET");
      if (refused) return refused;
      if (!(await getProject(db, id))) return errorResponse(404, "project not found");
      return json(200, { items: await listItemsWithAttention(db, id) });
    }
    if (sub === "ticket-sync") {
      const refused = allow("GET");
      if (refused) return refused;
      if (!(await getProject(db, id))) return errorResponse(404, "project not found");
      return agentRead(() => env.PROJECT_AGENT.getByName(id).ticketSyncOptions(id), { projectId: id });
    }
    if (sub === "chats") {
      const refused = allow("POST");
      if (refused) return refused;
      if (!(await getProject(db, id))) return errorResponse(404, "project not found");
      return json(201, { chat: await createChat(db, id) });
    }
    if (sub === "attachments") {
      const refused = allow("POST");
      if (refused) return refused;
      if (!(await getProject(db, id))) return errorResponse(404, "project not found");
      return uploadAttachment(request, env, id);
    }
    if (sub === "chat") {
      const refused = allow("GET");
      if (refused) return refused;
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return errorResponse(426, "expected a WebSocket upgrade");
      if (!(await getProject(db, id))) return errorResponse(404, "project not found");
      // The agent's fetch takes the upgrade with `?projectId=` and tags the socket with the project.
      const agentUrl = `https://project-agent/chat?projectId=${encodeURIComponent(id)}`;
      return env.PROJECT_AGENT.getByName(id).fetch(new Request(agentUrl, { headers: request.headers }));
    }
  }

  // /api/attachments/:id
  if (segments.length === 2 && segments[0] === "attachments") {
    const refused = allow("GET");
    if (refused) return refused;
    return serveAttachment(env, segments[1]);
  }

  // /api/items/:id
  if (segments.length === 2 && segments[0] === "items") {
    const refused = allow("GET");
    if (refused) return refused;
    const id = segments[1];
    const item = UUID.test(id) ? await getItem(db, id) : null;
    if (!item) return errorResponse(404, "item not found");
    const after = parseAfter(new URL(request.url).searchParams.get("after"));
    const [events, modelCalls, needsAttention, attempts, syncState, failed] = await Promise.all([
      listEvents(db, id),
      listModelCalls(db, id),
      itemAttention(db, item),
      listRuns(db, id),
      syncStateOf(db, id),
      failedUpdatesOf(db, id),
    ]);
    const run = attempts.at(-1) ?? null;
    const feed = run ? await listRunEvents(db, run.id, after, MAX_FEED_EVENTS) : [];
    const runs = attempts
      .slice(0, -1)
      .map(({ id, attempt, kind, prNumber, status, outcome, spentUsd, startedAt, endedAt }) => ({ id, attempt, kind, prNumber, status, outcome, spentUsd, startedAt, endedAt }));
    return json(200, { item: { ...item, needsAttention }, events, modelCalls, run, feed, runs, sync: { state: syncState, failed } });
  }

  // /api/items/:id/ticket-statuses: the Stop dialog's status list, from the project's agent
  if (segments.length === 3 && segments[0] === "items" && segments[2] === "ticket-statuses") {
    const refused = allow("GET");
    if (refused) return refused;
    const id = segments[1];
    const item = UUID.test(id) ? await getItem(db, id) : null;
    if (!item) return errorResponse(404, "item not found");
    return agentRead(() => env.PROJECT_AGENT.getByName(item.projectId).ticketStatusOptions(item.projectId, item.id), { itemId: id });
  }

  // /api/items/:id/<verb>
  if (segments.length === 3 && segments[0] === "items") {
    const id = segments[1];
    const verb = segments[2];
    if (!UUID.test(id) || !isVerb(verb)) return errorResponse(404, "not found");
    const refused = allow("POST");
    if (refused) return refused;
    // The project comes from the item, never from the client.
    const item = await getItem(db, id);
    if (!item) return errorResponse(404, "item not found");
    return steerBuild(request, env, item, verb);
  }

  // /api/settings/*, /api/notifications, /api/spend: the factory budget and its emails
  if (segments[0] === "settings" || segments[0] === "notifications" || segments[0] === "spend") {
    const handled = await handleBudgetApi(request, env, segments);
    if (handled) return handled;
  }

  return errorResponse(404, "not found");
}

// ---------- chat attachments ----------

// The file name is URL-encoded in X-Filename; one that doesn't decode is treated as no name.
function uploadName(request: Request): string {
  const raw = request.headers.get("X-Filename");
  if (raw === null) return sanitizeName(null);
  try {
    return sanitizeName(decodeURIComponent(raw));
  } catch {
    return sanitizeName(null);
  }
}

/**
 * The raw file as the body, its name in X-Filename. It doesn't use readBody (JSON, 1 MB): attachment.ts
 * streams the body with its own size check. The Content-Type is advisory, so the bytes decide what the file is.
 */
async function uploadAttachment(request: Request, env: Env, projectId: string): Promise<Response> {
  const result = await storeAttachment(env, d1Sql(env.DB), projectId, uploadName(request), request.body, Date.now());
  if ("error" in result) return errorResponse(result.status, result.error);
  // The project's alarm must come due in time to delete the file if nobody sends it. The upload is
  // stored either way, so a failure here is logged, not the user's error.
  try {
    await env.PROJECT_AGENT.getByName(projectId).armAttachmentSweep(projectId);
  } catch (err) {
    console.error("api.attachment_sweep_arm_failed", { projectId, error: describeError(err) });
  }
  return json(201, result);
}

// RFC 6266: a plain ASCII name for old clients, and the real one percent-encoded for the rest.
function inlineDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/**
 * Serves an attachment: text as plain text, an image with its stored type, never as HTML. There is one
 * Access-protected user, so the check is that the file's project still exists and isn't archived.
 */
async function serveAttachment(env: Env, id: string): Promise<Response> {
  const db = d1Sql(env.DB);
  const attachment = UUID.test(id) ? await getAttachment(db, id) : null;
  const project = attachment ? await getProject(db, attachment.projectId) : null;
  if (!attachment || !project || project.archivedAt !== null) return errorResponse(404, "attachment not found");
  const object = await env.ATTACHMENTS.get(attachment.r2Key);
  if (!object) return errorResponse(404, "attachment not found");
  return new Response(object.body, {
    headers: {
      "Content-Type": attachment.kind === "text" ? "text/plain; charset=utf-8" : attachment.mime,
      "Content-Disposition": inlineDisposition(attachment.name),
      "X-Content-Type-Options": "nosniff",
      // Whatever the file is, the browser may not run or embed anything from it.
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=3600",
    },
  });
}

// ---------- following and steering a build ----------

// The most feed lines one response carries: the latest ones, or the next ones after `after=`.
const MAX_FEED_EVENTS = 500;
const MAX_NOTE_CHARS = 4000;

const VERBS = ["start", "stop", "answer", "nudge", "retry", "budget", "sync"] as const;
type Verb = (typeof VERBS)[number];
const isVerb = (s: string): s is Verb => (VERBS as readonly string[]).includes(s);

const TextBody = z.strictObject({ text: z.string().min(1).max(MAX_NOTE_CHARS) });
const RetryBody = z.strictObject({ note: z.string().max(MAX_NOTE_CHARS).optional() });
const BudgetBody = z.strictObject({ usd: z.number().positive().max(1000) });
// The Stop dialog: the reason becomes the ticket's comment; statusId is one of the ticket's statuses, or null.
const StopBody = z.strictObject({
  reason: z.string().trim().min(1).max(2000),
  statusId: z.string().min(1).max(200).nullable(),
  keepInQueue: z.boolean(),
});

const UNREACHABLE = "Couldn't reach the build. Try again.";

// `after=` is a feed line's id: a plain non-negative integer.
function parseAfter(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const after = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(after)) throw new BadRequest("after must be a feed event id");
  return after;
}

/**
 * Passes the user's verb to the item's project agent. A refusal is a 409 with its reason, a missing
 * item 404; anything else (the run's agent unreachable, a network fault) is a plain 502, with the
 * cause logged for Phil's developers and none of it in the response.
 */
async function steerBuild(request: Request, env: Env, item: Item, verb: Verb): Promise<Response> {
  const agent = env.PROJECT_AGENT.getByName(item.projectId);
  let call: () => Promise<BuildResult>;
  switch (verb) {
    case "start":
      call = () => agent.requestBuild(item.projectId, item.id);
      break;
    case "stop": {
      const stop = parse(StopBody, await readBody(request));
      call = () => agent.stopWork(item.projectId, item.id, stop);
      break;
    }
    case "answer": {
      const { text } = parse(TextBody, await readBody(request));
      call = () => agent.answerRun(item.projectId, item.id, text);
      break;
    }
    case "nudge": {
      const { text } = parse(TextBody, await readBody(request));
      call = () => agent.nudgeRun(item.projectId, item.id, text);
      break;
    }
    case "retry": {
      const { note } = parse(RetryBody, await readBody(request));
      call = () => agent.retryBuild(item.projectId, item.id, note ?? null);
      break;
    }
    case "budget": {
      const { usd } = parse(BudgetBody, await readBody(request));
      call = () => agent.raiseRunBudget(item.projectId, item.id, usd);
      break;
    }
    case "sync":
      call = () => agent.retrySync(item.projectId, item.id);
      break;
  }
  let result: BuildResult;
  try {
    result = await call();
  } catch (err) {
    console.error("api.build_call_failed", { itemId: item.id, verb, error: describeError(err) });
    return errorResponse(502, UNREACHABLE);
  }
  if (result.ok) return json(200, { ok: true });
  // The agent's own 502s carry detail meant for logs, except Stop's: its only 502 is the ticket's statuses
  // that couldn't be read, which the dialog shows.
  return errorResponse(result.status, result.status === 502 && verb !== "stop" ? UNREACHABLE : result.error);
}

/**
 * A read the project's agent answers with data or `{ error }` (the ticket system couldn't be read): data is
 * a 200, `{ error }` a 502 with the agent's message (written for the user), and an agent that can't be
 * reached a plain 502.
 */
async function agentRead<T extends object>(call: () => Promise<T | { error: string }>, detail: Record<string, string>): Promise<Response> {
  let result: T | { error: string };
  try {
    result = await call();
  } catch (err) {
    console.error("api.agent_read_failed", { ...detail, error: describeError(err) });
    return errorResponse(502, "Couldn't reach Phil. Try again.");
  }
  if ("error" in result) return errorResponse(502, result.error);
  return json(200, result);
}

/**
 * Status goes through the ProjectAgent's setPaused (so pausing and resuming run in the project's serial
 * chain and resuming re-checks what arrived meanwhile); every other field through updateProject. Any
 * source field replaces the source: kind and ref default to the current ones, and the parent is only
 * what the request gives.
 */
async function patchProject(request: Request, env: Env, id: string): Promise<Response> {
  const db = d1Sql(env.DB);
  const input = parse(PatchProject, await readBody(request));
  const current = await getProject(db, id);
  if (!current) return errorResponse(404, "project not found");

  const { status, archived, sourceKind, sourceRef, sourceParentRef, ...rest } = input;
  const patch: Partial<Omit<Project, "id">> = { ...rest };
  // An archived project stays paused until it is unarchived (the same request may do both).
  if (status === "active" && current.archivedAt !== null && archived !== false) {
    return errorResponse(409, "Unarchive the project first.");
  }
  // Archiving needs nothing in flight; the project is then paused, so no new work starts. Unarchiving only
  // clears the date and leaves the project paused for the user to resume.
  if (archived === true) {
    const working = (await listItems(db, id)).filter((item) => WORKING_STATES.has(item.state));
    if (working.length > 0) return errorResponse(409, `Stop these first: ${working.map((item) => item.externalKey).join(", ")}`);
    if (current.archivedAt === null) patch.archivedAt = Date.now();
  } else if (archived === false) {
    patch.archivedAt = null;
  }
  if (sourceKind !== undefined || sourceRef !== undefined || sourceParentRef !== undefined) {
    const kind = sourceKind ?? current.sourceKind;
    const ref = sourceRef ?? current.sourceRef;
    const parent = sourceParentRef ?? undefined;
    const problem = sourceError(kind, ref, parent);
    if (problem) return errorResponse(400, problem);
    Object.assign(patch, { sourceKind: kind, sourceRef: ref, sourceParentRef: parent });
  }

  const wanted = archived === true ? "paused" : status;
  const pause = wanted !== undefined && wanted !== current.status;
  // Archiving pauses before archived_at is written, so an agent that can't be reached leaves the project
  // paused but not archived, never archived and still active.
  if (archived === true && pause) await env.PROJECT_AGENT.getByName(id).setPaused(id, true);
  if (Object.keys(patch).length > 0) {
    try {
      await updateProject(db, id, patch);
    } catch (err) {
      if (err instanceof SourceOverlapError) return errorResponse(409, "another project already covers this source");
      throw err;
    }
  }
  if (archived !== true && pause) {
    await env.PROJECT_AGENT.getByName(id).setPaused(id, wanted === "paused");
  }
  return json(200, { project: await getProject(db, id) });
}
