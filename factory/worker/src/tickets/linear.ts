import type { Env } from "../env";
import { isMention } from "./mention";
import {
  BadSignatureError,
  ChangeRefusedError,
  TicketApiError,
  changeLabels,
  httpStatusRetryable,
  listLimit,
  refuseLocally,
  type PlanningOptions,
  type Priority,
  type StatusType,
  type Ticket,
  type TicketAdapter,
  type TicketChanges,
  type TicketComment,
  type TicketEvent,
  type TicketFilters,
  type TicketStatus,
} from "./types";

export { BadSignatureError };

const API = "https://api.linear.app";
const MAX_WEBHOOK_AGE_MS = 60_000;
const CLOSED_TYPES = new Set(["completed", "canceled"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------- webhooks ----------

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** HMAC-SHA256 over the raw bytes; `subtle.verify` compares in constant time. */
async function verifySignature(body: ArrayBuffer, header: string | null, secret: string): Promise<boolean> {
  if (!header) return false;
  const expected = hexToBytes(header);
  if (!expected) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, expected, body);
}

type LinearActor = { id?: string; type?: string } | null | undefined;
type WebhookLabel = { id?: string; name?: string };
type WebhookState = { id?: string; name?: string; type?: string } | null | undefined;
type WebhookIssue = {
  id: string;
  identifier?: string;
  title?: string;
  url?: string;
  description?: string | null;
  teamId?: string;
  team?: { id?: string };
  projectId?: string | null;
  project?: { id?: string } | null;
  labelIds?: string[];
  labels?: WebhookLabel[];
  state?: WebhookState;
  stateId?: string;
  completedAt?: string | null;
  canceledAt?: string | null;
};

type WebhookPayload = {
  action?: string;
  type?: string;
  actor?: LinearActor;
  url?: string;
  webhookTimestamp?: number;
  data?: Record<string, unknown>;
  updatedFrom?: Record<string, unknown>;
};

/** True when a ProseMirror body tree has a node whose attrs.id is the given user (a mention of the app user). */
function mentionsUser(node: unknown, userId: string): boolean {
  if (!userId || node === null || typeof node !== "object") return false;
  if (Array.isArray(node)) return node.some((child) => mentionsUser(child, userId));
  const record = node as Record<string, unknown>;
  const attrs = record.attrs as Record<string, unknown> | undefined;
  if (attrs && attrs.id === userId) return true;
  return Object.values(record).some((value) => mentionsUser(value, userId));
}

function bodyDataMentions(bodyData: unknown, userId: string): boolean {
  if (typeof bodyData === "string") {
    try {
      return mentionsUser(JSON.parse(bodyData), userId);
    } catch {
      return false;
    }
  }
  return mentionsUser(bodyData, userId);
}

/**
 * Looks up an issue's team, project and display fields; used when a Comment webhook lacks them.
 * The resolver MUST return null for issues outside the configured team/project. Its teamId and projectId
 * are validated as UUIDs here, and a malformed result makes the event null.
 */
export type ResolveIssue = (issueId: string) => Promise<{ teamId: string; projectId?: string; identifier: string; url: string; title: string } | null>;

/**
 * Verifies and maps a Linear webhook to a TicketEvent. Returns null for events Phil does not act on.
 * Throws BadSignatureError on a bad or missing signature, a stale timestamp, or a missing delivery id.
 * `appHandles` are the app user's mention handles: Linear writes a mention of the app in the comment
 * body as `@<display name>` (for example `@philsoftwarefactory`), and the Comment webhook carries no
 * bodyData, so the handle is how such a mention is recognised.
 */
export async function parseLinearWebhook(
  request: Request,
  secret: string,
  appUserId: string,
  resolveIssue?: ResolveIssue,
  appHandles: string[] = [],
): Promise<TicketEvent | null> {
  if (!appUserId) throw new Error("LINEAR_APP_USER_ID is not configured");
  const raw = await request.arrayBuffer();
  if (!(await verifySignature(raw, request.headers.get("Linear-Signature"), secret))) throw new BadSignatureError();

  const payload = JSON.parse(new TextDecoder().decode(raw)) as WebhookPayload;
  if (typeof payload.webhookTimestamp !== "number" || Math.abs(Date.now() - payload.webhookTimestamp) > MAX_WEBHOOK_AGE_MS) {
    throw new BadSignatureError("stale or missing webhook timestamp");
  }
  // The dedup keys on the delivery id, so an empty one is never acceptable.
  const deliveryId = request.headers.get("Linear-Delivery");
  if (!deliveryId) throw new BadSignatureError("missing delivery id");

  const actorType = payload.actor?.type?.toLowerCase();
  const actor = {
    id: payload.actor?.id ?? "",
    isBot: actorType !== undefined && actorType !== "user",
    // For comments, data.userId also identifies the author, and for a new issue data.creatorId its
    // creator, so Phil's own comments and tickets (createTicket, from chat) are caught even if actor is odd.
    isPhil:
      payload.actor?.id === appUserId ||
      (payload.type === "Comment" && payload.data?.userId === appUserId) ||
      (payload.type === "Issue" && payload.action === "create" && payload.data?.creatorId === appUserId),
    // Provisional and fail-closed: a guest, app or integration can also act on issues, so trust needs a
    // user lookup. The webhook route resolves it with linearActorTrusted after parsing.
    trusted: false,
  };
  const data = payload.data;
  if (!data) return null;

  if (payload.type === "Comment" && payload.action === "create") {
    // Linear's documented Comment payload has only id, body, issueId and userId, so the issue usually needs resolving.
    const issue = (data.issue ?? {}) as { id?: string; title?: string; identifier?: string; url?: string; teamId?: string; team?: { id?: string }; projectId?: string | null; project?: { id?: string } | null };
    const issueId = typeof data.issueId === "string" ? data.issueId : (issue.id ?? "");
    if (!UUID.test(issueId)) return null;
    let teamId = issue.teamId ?? issue.team?.id;
    let projectId: string | null | undefined = issue.projectId ?? issue.project?.id ?? null;
    let identifier = issue.identifier;
    let url = issue.url;
    let title = issue.title;
    if (!teamId || identifier === undefined || url === undefined || title === undefined) {
      const resolved = resolveIssue ? await resolveIssue(issueId) : null;
      if (!resolved || !UUID.test(resolved.teamId)) return null;
      if (resolved.projectId != null && !UUID.test(resolved.projectId)) return null;
      teamId = resolved.teamId;
      projectId = resolved.projectId ?? null;
      identifier = resolved.identifier;
      url = resolved.url;
      title = resolved.title;
    }
    const body = typeof data.body === "string" ? data.body : "";
    const mentioned = isMention(body, ["phil", ...appHandles]) || bodyDataMentions(data.bodyData, appUserId);
    return {
      deliveryId,
      kind: mentioned ? "mention" : "commented",
      source: { kind: "linear", ref: projectId ?? teamId, parentRef: teamId },
      ticket: { externalId: issueId, externalKey: identifier, url, title },
      actor,
      commentId: String(data.id ?? ""),
      commentBody: body,
    };
  }

  if (payload.type === "Issue" && (payload.action === "update" || payload.action === "create" || payload.action === "remove")) {
    const issue = data as unknown as WebhookIssue;
    const from = payload.updatedFrom ?? {};
    const teamId = issue.teamId ?? issue.team?.id;
    if (!issue.id || !teamId) return null;
    const projectId = issue.projectId ?? issue.project?.id ?? null;
    const base = {
      deliveryId,
      source: { kind: "linear" as const, ref: projectId ?? teamId, parentRef: teamId },
      ticket: { externalId: issue.id, externalKey: issue.identifier ?? "", url: issue.url ?? "", title: issue.title ?? "" },
      actor,
    };

    if (payload.action === "remove") return { ...base, kind: "deleted" };

    // The state the issue is in now, when the payload names it fully.
    const stateId = issue.state?.id ?? issue.stateId;
    const status: TicketStatus | undefined =
      stateId && issue.state?.name && issue.state.type ? { id: stateId, name: issue.state.name, type: statusType(issue.state.type) } : undefined;

    // A new issue that already carries phil is picked up like one labelled later. A closed one isn't.
    if (payload.action === "create") {
      const hasPhil = (issue.labels ?? []).some((l) => l.name?.toLowerCase() === "phil");
      const closed = CLOSED_TYPES.has(issue.state?.type ?? "");
      return hasPhil && !closed ? { ...base, kind: "labeled", label: "phil" } : null;
    }

    // Priority when one update changes several things: closed/reopened > moved > labeled/unlabeled (phil only) > edited.
    if ("stateId" in from) {
      const nowClosed = CLOSED_TYPES.has(issue.state?.type ?? "");
      const fromState = from.state as WebhookState;
      const wasClosed = fromState?.type ? CLOSED_TYPES.has(fromState.type) : Boolean(from.completedAt) || Boolean(from.canceledAt);
      if (nowClosed && !wasClosed) return { ...base, kind: "closed", ...(status ? { status } : {}) };
      if (!nowClosed && wasClosed) return { ...base, kind: "reopened" };
      // Between two open states. The old state's type is often missing, so a missing one counts as open.
      if (!nowClosed && !wasClosed && status && typeof from.stateId === "string" && from.stateId !== status.id) return { ...base, kind: "moved", status };
    }

    if (Array.isArray(from.labelIds)) {
      const before = new Set(from.labelIds as string[]);
      const now = new Set(issue.labelIds ?? []);
      const nameOf = new Map((issue.labels ?? []).map((l) => [l.id, l.name?.toLowerCase()]));
      const philNow = [...now].some((id) => nameOf.get(id) === "phil");
      const addedPhil = [...now].some((id) => !before.has(id) && nameOf.get(id) === "phil");
      // updatedFrom has label ids only, so a removed label's name is unknown. Removing phil is inferred: some label
      // left and phil is no longer present. Removing any other label while phil remains is not an unlabel.
      const removedSome = [...before].some((id) => !now.has(id));
      if (addedPhil) return { ...base, kind: "labeled", label: "phil" };
      if (removedSome && !philNow) return { ...base, kind: "unlabeled", label: "phil" };
    }

    if ("description" in from) return { ...base, kind: "edited" };
  }

  return null;
}

// ---------- app authentication ----------

// Per-isolate cache of app-actor tokens, keyed by client id.
const tokenCache = new Map<string, { token: string; expiresAt: number }>();
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export function clearLinearTokenCache(): void {
  tokenCache.clear();
}

/** Obtains the app-actor token via the OAuth client_credentials grant (tokens last 30 days, no refresh token). */
export async function linearAccessToken(env: Env, fetchImpl: typeof fetch = fetch): Promise<string> {
  const cached = tokenCache.get(env.LINEAR_CLIENT_ID);
  if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) return cached.token;

  const response = await fetchImpl(`${API}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      scope: "read,write",
      client_id: env.LINEAR_CLIENT_ID,
      client_secret: await env.LINEAR_CLIENT_SECRET.get(),
    }),
  });
  if (!response.ok) throw new Error(`Linear token request failed: ${response.status}`);
  const granted = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!granted.access_token || typeof granted.expires_in !== "number") throw new Error("Linear token request failed: malformed response");
  tokenCache.set(env.LINEAR_CLIENT_ID, { token: granted.access_token, expiresAt: Date.now() + granted.expires_in * 1000 });
  return granted.access_token;
}

// ---------- routing lookup ----------

/**
 * Unscoped and read-only: an issue's team, project and display fields, so the webhook route can find the
 * project that covers it (a Comment webhook carries only the issue ID). Null when Linear has no such issue.
 * Every write goes through a project's scoped adapter, never through this.
 */
export async function linearIssueRef(
  _env: Env,
  accessToken: string,
  issueId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ teamId: string; projectId?: string; identifier: string; url: string; title: string } | null> {
  if (!UUID.test(issueId)) throw new Error("invalid issue id");
  const response = await fetchImpl(`${API}/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({
      query: `query($id: String!) { issue(id: $id) { team { id } project { id } identifier url title } }`,
      variables: { id: issueId },
    }),
  });
  if (!response.ok) throw new Error(`Linear issue lookup failed: ${response.status}`);
  type Ref = { team?: { id: string } | null; project?: { id: string } | null; identifier: string; url: string; title: string };
  const result = (await response.json()) as { data?: { issue?: Ref | null } | null; errors?: Array<{ message?: string }> };
  const issue = result.data?.issue;
  if (!issue) {
    // Linear answers an unknown ID with an "Entity not found" error rather than a null issue.
    const notFound = !result.errors?.length || result.errors.every((e) => /not found/i.test(e.message ?? ""));
    if (notFound) return null;
    throw new Error("Linear issue lookup failed: graphql error");
  }
  if (!issue.team?.id) return null;
  return {
    teamId: issue.team.id,
    ...(issue.project?.id ? { projectId: issue.project.id } : {}),
    identifier: issue.identifier,
    url: issue.url,
    title: issue.title,
  };
}

// ---------- actor trust ----------

// Per-isolate cache of looked-up actors' trust, keyed by user ID. Only answered lookups are cached.
const actorTrustCache = new Map<string, { trusted: boolean; expiresAt: number }>();
const ACTOR_TRUST_TTL_MS = 10 * 60_000;
const ACTOR_TRUST_CACHE_MAX = 500;

export function clearLinearActorCache(): void {
  actorTrustCache.clear();
}

/**
 * Whether a webhook's actor may make Phil work: only a person in the workspace, so not a guest, a deactivated
 * account or an app user. A bot actor (an app or integration, any non-"user" type) or one with no ID is
 * untrusted without a lookup, and a failed lookup is untrusted too (fail closed).
 */
export async function linearActorTrusted(
  accessToken: string,
  actor: { id: string; isBot: boolean },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (actor.isBot || !UUID.test(actor.id)) return false;
  const now = Date.now();
  const cached = actorTrustCache.get(actor.id);
  if (cached && cached.expiresAt > now) return cached.trusted;

  let trusted: boolean;
  try {
    const response = await fetchImpl(`${API}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ query: `query($id: String!) { user(id: $id) { id guest active app } }`, variables: { id: actor.id } }),
    });
    if (!response.ok) return false;
    const result = (await response.json()) as { data?: { user?: { id?: string; guest?: boolean; active?: boolean; app?: boolean } | null } | null };
    const user = result.data?.user;
    if (!user || user.id !== actor.id) return false;
    trusted = user.guest === false && user.active !== false && user.app !== true;
  } catch {
    return false;
  }

  actorTrustCache.delete(actor.id);
  if (actorTrustCache.size >= ACTOR_TRUST_CACHE_MAX) {
    for (const [id, entry] of actorTrustCache) if (entry.expiresAt <= now) actorTrustCache.delete(id);
    // Still full: drop the oldest entry (a Map iterates in insertion order).
    if (actorTrustCache.size >= ACTOR_TRUST_CACHE_MAX) actorTrustCache.delete(actorTrustCache.keys().next().value!);
  }
  actorTrustCache.set(actor.id, { trusted, expiresAt: now + ACTOR_TRUST_TTL_MS });
  return trusted;
}

// ---------- API adapter ----------

type GqlIssue = {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
  state?: { name?: string; type?: string } | null;
  labels?: { nodes: Array<{ name: string }> };
  team?: { id: string } | null;
  project?: { id: string; name?: string } | null;
  creator?: { name?: string | null; displayName?: string | null } | null;
  priority?: number | null;
  estimate?: number | null;
  dueDate?: string | null;
  updatedAt?: string;
  projectMilestone?: { id: string; name: string } | null;
  cycle?: { id: string; number: number; name?: string | null } | null;
  comments?: {
    nodes: Array<{ id: string; body: string; createdAt: string; user?: { id: string; guest?: boolean } | null; botActor?: { id: string } | null }>;
  };
};

const ISSUE_FIELDS =
  `id identifier title description url labels { nodes { name } } team { id } creator { name displayName } ` +
  `priority estimate dueDate updatedAt state { name type } project { id name } projectMilestone { id name } cycle { id number name }`;
// Issue keys as people write them (ENG-12). Linear's issue(id:) takes one in place of the UUID.
const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

type GqlCycle = { id: string; number: number; name?: string | null; startsAt: string; endsAt: string; isActive: boolean };
type GqlProject = { id: string; name: string; completedAt?: string | null; canceledAt?: string | null; projectMilestones?: { nodes: Array<{ id: string; name: string }> } };

const PROJECT_FIELDS = `id name completedAt canceledAt projectMilestones { nodes { id name } }`;
// Cycles that haven't ended: the current one and those to come. The filter travels as a variable.
const CYCLE_FIELDS = `cycles(first: 20, filter: $cycleFilter) { nodes { id number name startsAt endsAt isActive } }`;
const TEAM_PLANNING_QUERY = `query($teamId: String!, $cycleFilter: CycleFilter) { team(id: $teamId) { projects(first: 100) { nodes { ${PROJECT_FIELDS} } } ${CYCLE_FIELDS} labels(first: 250) { nodes { name } } } }`;
const PROJECT_PLANNING_QUERY = `query($teamId: String!, $projectId: String!, $cycleFilter: CycleFilter) { project(id: $projectId) { ${PROJECT_FIELDS} } team(id: $teamId) { ${CYCLE_FIELDS} labels(first: 250) { nodes { name } } } }`;
const UPCOMING_CYCLES = 3;

// Urgent first and "no priority" (0) last; Linear can only order by update or creation time.
const priorityRank = (p: Priority | null) => (p === null || p === 0 ? 5 : p);
const cycleName = (c: { number: number; name?: string | null }) => c.name || `Cycle ${c.number}`;
const asPriority = (p: number | null | undefined): Priority | null => (p === 0 || p === 1 || p === 2 || p === 3 || p === 4 ? p : null);
// User.guest (Boolean!): a guest is limited to some teams and isn't one of the workspace's people.
const COMMENT_FIELDS = `comments(first: 100) { nodes { id body createdAt user { id guest } botActor { id } } }`;

function issueId(externalId: string): string {
  if (!UUID.test(externalId)) throw new TicketApiError("invalid issue id", null, false);
  return externalId;
}

type GqlError = { message?: string; extensions?: { code?: string } };

const rateLimited = (errors: GqlError[] | undefined) => errors?.some((e) => e.extensions?.code === "RATELIMITED") === true;

// "duplicate" is a Linear state type the factory treats as canceled.
const STATUS_TYPES = new Set<string>(["triage", "backlog", "unstarted", "started", "completed", "canceled"]);
const statusType = (type: string): StatusType => (STATUS_TYPES.has(type) ? (type as StatusType) : "canceled");

/**
 * The id Linear gives a comment posted with this key: SHA-256 of `phil-sync:<key>`, its first 16 bytes
 * shaped as a version 4 UUID. A retried post sends the same id, so Linear refuses a second copy, and
 * hasComment can ask for the comment by that id.
 */
export async function commentIdFor(key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`phil-sync:${key}`)));
  const bytes = digest.slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function linearAdapter(
  _env: Env,
  accessToken: string,
  scope: { teamId: string; projectId?: string },
  fetchImpl: typeof fetch = fetch,
): TicketAdapter {
  const { teamId, projectId } = scope;
  if (!UUID.test(teamId)) throw new Error("invalid team id");
  if (projectId !== undefined && !UUID.test(projectId)) throw new Error("invalid project id");

  /** Every value travels as a GraphQL variable; query text is constant, so nothing can be injected into it. */
  async function gqlResult<T>(query: string, variables: Record<string, unknown>, what: string): Promise<{ data?: T | null; errors?: GqlError[] }> {
    const response = await fetchImpl(`${API}/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ query, variables }),
    });
    if (!response.ok) {
      // Linear reports its rate limit as an HTTP 400 whose body carries the RATELIMITED code.
      let limited = false;
      if (response.status === 400) {
        const body = (await response.json().catch(() => null)) as { errors?: GqlError[] } | null;
        limited = rateLimited(body?.errors);
      }
      throw new TicketApiError(`Linear ${what} failed: ${response.status}`, response.status, limited || httpStatusRetryable(response.status));
    }
    return (await response.json()) as { data?: T | null; errors?: GqlError[] };
  }

  async function gql<T>(query: string, variables: Record<string, unknown>, what: string): Promise<T> {
    const result = await gqlResult<T>(query, variables, what);
    if (result.errors?.length || !result.data) throw new TicketApiError(`Linear ${what} failed: graphql error`, null, rateLimited(result.errors));
    return result.data;
  }

  const notFoundOnly = (errors: GqlError[] | undefined) => !errors?.length || errors.every((e) => /not found/i.test(e.message ?? ""));

  const inScope = (issue: { team?: { id?: string } | null; project?: { id?: string } | null }) =>
    issue.team?.id === teamId && (projectId === undefined || issue.project?.id === projectId);

  type GqlState = { id: string; name: string; type: string };

  async function listStatuses(): Promise<TicketStatus[]> {
    const data = await gql<{ team: { states: { nodes: Array<GqlState & { position: number }> } } }>(
      `query($teamId: String!) { team(id: $teamId) { states { nodes { id name type position } } } }`,
      { teamId },
      "list statuses",
    );
    return [...data.team.states.nodes].sort((a, b) => a.position - b.position).map((s) => ({ id: s.id, name: s.name, type: statusType(s.type) }));
  }

  // The team and project, in any state: for a search that asks for closed tickets too.
  const anyStateFilter = () => ({
    team: { id: { eq: teamId } },
    ...(projectId !== undefined ? { project: { id: { eq: projectId } } } : {}),
  });

  const scopeFilter = (extra: Record<string, unknown> = {}) => ({
    ...anyStateFilter(),
    state: { type: { nin: [...CLOSED_TYPES] } },
    ...extra,
  });

  /** The token is workspace-wide, so every write first confirms the issue belongs to this team/project. */
  async function assertInScope(externalId: string): Promise<void> {
    const data = await gql<{ issue: GqlIssue | null }>(
      `query($id: String!) { issue(id: $id) { team { id } project { id } } }`,
      { id: externalId },
      "scope check",
    );
    if (!data.issue || !inScope(data.issue)) throw new TicketApiError("issue out of scope", 404, false);
  }

  const toComment = (c: NonNullable<GqlIssue["comments"]>["nodes"][number]): TicketComment => ({
    id: c.id,
    author: { id: c.user?.id ?? c.botActor?.id ?? "", isBot: !c.user },
    body: c.body,
    createdAt: c.createdAt,
    // Only a workspace user who isn't a guest. A comment from a bot actor (an integration) or synced
    // from outside Linear (no user) is not one of the ticket's people.
    trusted: c.user?.guest === false,
  });

  const toTicket = (issue: GqlIssue): Ticket => ({
    externalId: issue.id,
    externalKey: issue.identifier,
    url: issue.url,
    title: issue.title,
    body: issue.description ?? "",
    labels: (issue.labels?.nodes ?? []).map((l) => l.name),
    state: CLOSED_TYPES.has(issue.state?.type ?? "") ? "closed" : "open",
    author: issue.creator?.name || issue.creator?.displayName || "unknown",
    comments: (issue.comments?.nodes ?? []).map(toComment),
    planning: {
      status: issue.state?.name ?? null,
      priority: asPriority(issue.priority),
      estimate: issue.estimate ?? null,
      dueDate: issue.dueDate ?? null,
      project: issue.project ? { id: issue.project.id, name: issue.project.name ?? "" } : null,
      milestone: issue.projectMilestone ? { id: issue.projectMilestone.id, name: issue.projectMilestone.name } : null,
      cycle: issue.cycle ? { id: issue.cycle.id, name: cycleName(issue.cycle), number: issue.cycle.number } : null,
      updatedAt: issue.updatedAt ?? "",
    },
  });

  /**
   * The list filter for TicketFilters, inside the scope filter. Null when the filters ask for another
   * project than the one this Phil project is scoped to, which can match nothing in scope.
   */
  function listFilter(filters: TicketFilters): Record<string, unknown> | null {
    const extra: Record<string, unknown> = {};
    if (filters.status !== undefined) extra.state = { type: { nin: [...CLOSED_TYPES] }, name: { eqIgnoreCase: filters.status } };
    if (filters.priority !== undefined) extra.priority = { eq: filters.priority };
    if (filters.projectId !== undefined) {
      if (projectId !== undefined && filters.projectId !== projectId) return null;
      if (projectId === undefined) extra.project = filters.projectId === "none" ? { null: true } : { id: { eq: filters.projectId } };
    }
    if (filters.cycleId !== undefined) {
      extra.cycle =
        filters.cycleId === "current" ? { isActive: { eq: true } } : filters.cycleId === "none" ? { null: true } : { id: { eq: filters.cycleId } };
    }
    if (filters.milestoneId !== undefined) {
      extra.projectMilestone = filters.milestoneId === "none" ? { null: true } : { id: { eq: filters.milestoneId } };
    }
    if (filters.label !== undefined) extra.labels = { some: { name: { eqIgnoreCase: filters.label } } };
    if (filters.dueBefore !== undefined) extra.dueDate = { lt: filters.dueBefore };
    return scopeFilter(extra);
  }

  async function labelId(name: string, create: boolean): Promise<string | null> {
    const found = await gql<{ team: { labels: { nodes: Array<{ id: string; name: string }> } } }>(
      `query($teamId: String!, $name: String!) { team(id: $teamId) { labels(filter: { name: { eqIgnoreCase: $name } }) { nodes { id name } } } }`,
      { teamId, name },
      "label lookup",
    );
    const existing = found.team.labels.nodes[0];
    if (existing) return existing.id;
    if (!create) return null;
    const created = await gql<{ issueLabelCreate: { issueLabel: { id: string } } }>(
      `mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { success issueLabel { id } } }`,
      { input: { name, teamId } },
      "create label",
    );
    return created.issueLabelCreate.issueLabel.id;
  }

  /**
   * Looks up one object a change names. Null when Linear has no such object ("Entity not found"), so the
   * caller refuses the change; any other failure throws.
   */
  async function lookup<T>(query: string, variables: Record<string, unknown>, what: string): Promise<T | null> {
    const result = await gqlResult<T>(query, variables, what);
    if (result.data && !result.errors?.length) return result.data;
    const notFound = !result.errors?.length || result.errors.every((e) => /not found/i.test(e.message ?? ""));
    if (notFound) return null;
    throw new Error(`Linear ${what} failed: graphql error`);
  }

  type ProjectTeams = { id: string; teams: { nodes: Array<{ id: string }> } };
  // Asks only whether this team is among the project's teams, so a project shared by many teams still answers.
  const PROJECT_TEAMS = `teams(filter: { id: { eq: $teamId } }) { nodes { id } }`;
  const projectInTeam = (project: ProjectTeams | null | undefined) => project?.teams.nodes.some((t) => t.id === teamId) === true;

  /**
   * Proves the issue and every project, cycle, milestone and label the changes name belong to this team
   * (and project, when scoped), and maps the changes to an IssueUpdateInput. It only reads: the token is
   * workspace-wide, and in trusted mode nothing else stands between the model and the write.
   */
  async function resolveChanges(id: string, changes: TicketChanges): Promise<Record<string, unknown>> {
    const externalId = issueId(id);
    refuseLocally(changes);
    const priority = changes.priority;
    if (priority !== undefined && asPriority(priority) === null) throw new ChangeRefusedError("Priority must be 0 (none) to 4 (low).");
    if (changes.projectId !== undefined && projectId !== undefined) throw new ChangeRefusedError("This project can't move tickets to another project.");

    const found = await lookup<{ issue: GqlIssue | null }>(`query($id: String!) { issue(id: $id) { team { id } project { id } } }`, { id: externalId }, "scope check");
    if (!found?.issue || !inScope(found.issue)) throw new ChangeRefusedError("That ticket isn't in this project.");

    const input: Record<string, unknown> = {};
    if (priority !== undefined) input.priority = priority;

    if (changes.projectId !== undefined && changes.projectId !== null) {
      const data = UUID.test(changes.projectId)
        ? await lookup<{ project: ProjectTeams | null }>(`query($id: String!, $teamId: ID) { project(id: $id) { id ${PROJECT_TEAMS} } }`, { id: changes.projectId, teamId }, "project lookup")
        : null;
      if (data?.project?.id !== changes.projectId || !projectInTeam(data.project)) throw new ChangeRefusedError("Project isn't in this team.");
    }
    if (changes.projectId !== undefined) input.projectId = changes.projectId;

    if (changes.cycleId !== undefined && changes.cycleId !== null) {
      const data = UUID.test(changes.cycleId)
        ? await lookup<{ cycle: { id: string; team?: { id: string } | null } | null }>(`query($id: String!) { cycle(id: $id) { id team { id } } }`, { id: changes.cycleId }, "cycle lookup")
        : null;
      if (data?.cycle?.id !== changes.cycleId || data.cycle.team?.id !== teamId) throw new ChangeRefusedError("Cycle isn't in this team.");
    }
    if (changes.cycleId !== undefined) input.cycleId = changes.cycleId;

    if (changes.milestoneId !== undefined && changes.milestoneId !== null) {
      type Milestone = { id: string; project?: ProjectTeams | null };
      const data = UUID.test(changes.milestoneId)
        ? await lookup<{ projectMilestone: Milestone | null }>(
            `query($id: String!, $teamId: ID) { projectMilestone(id: $id) { id project { id ${PROJECT_TEAMS} } } }`,
            { id: changes.milestoneId, teamId },
            "milestone lookup",
          )
        : null;
      const milestone = data?.projectMilestone;
      if (milestone?.id !== changes.milestoneId || !projectInTeam(milestone.project)) throw new ChangeRefusedError("Milestone isn't in this team.");
      // The project the ticket will be in once the change lands: the one it names, else its current one.
      const resultingProject = changes.projectId !== undefined ? changes.projectId : (found.issue.project?.id ?? null);
      if (resultingProject === null || milestone.project?.id !== resultingProject) throw new ChangeRefusedError("That milestone belongs to another project.");
    }
    if (changes.milestoneId !== undefined) input.projectMilestoneId = changes.milestoneId;

    if (changes.dueDate !== undefined) input.dueDate = changes.dueDate;

    // Labels are the team's existing ones; a change never creates a label.
    const labelIds = async (names: string[] | undefined) => {
      const ids: string[] = [];
      for (const name of changeLabels(names)) {
        const lid = await labelId(name, false);
        if (!lid) throw new ChangeRefusedError(`There's no label named ${name}.`);
        ids.push(lid);
      }
      return ids;
    };
    if (changes.addLabels !== undefined) input.addedLabelIds = await labelIds(changes.addLabels);
    if (changes.removeLabels !== undefined) input.removedLabelIds = await labelIds(changes.removeLabels);
    return input;
  }

  return {
    async getTicket(id) {
      const externalId = issueId(id);
      const data = await gql<{ issue: GqlIssue | null }>(
        `query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} ${COMMENT_FIELDS} } }`,
        { id: externalId },
        "get issue",
      );
      if (!data.issue || !inScope(data.issue)) throw new Error("issue not found in this team or project");
      return toTicket(data.issue);
    },

    async searchTickets(text, opts) {
      const data = await gql<{ searchIssues: { nodes: GqlIssue[] } }>(
        `query($term: String!, $first: Int!, $filter: IssueFilter) { searchIssues(term: $term, first: $first, filter: $filter) { nodes { ${ISSUE_FIELDS} } } }`,
        { term: text, first: opts.limit, filter: opts.includeClosed ? anyStateFilter() : scopeFilter() },
        "search issues",
      );
      return data.searchIssues.nodes.filter(inScope).map(toTicket);
    },

    async recentOpenTickets(limit) {
      const data = await gql<{ issues: { nodes: GqlIssue[] } }>(
        `query($first: Int!, $filter: IssueFilter) { issues(first: $first, filter: $filter, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } } }`,
        { first: limit, filter: scopeFilter() },
        "list issues",
      );
      return data.issues.nodes.filter(inScope).map(toTicket);
    },

    async createTicket(input) {
      const labelIds: string[] = [];
      for (const label of input.labels) labelIds.push((await labelId(label, true))!);
      const data = await gql<{ issueCreate: { issue: GqlIssue } }>(
        `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
        { input: { teamId, ...(projectId !== undefined ? { projectId } : {}), title: input.title, description: input.body, labelIds } },
        "create issue",
      );
      return toTicket(data.issueCreate.issue);
    },

    async postComment(id, body, opts) {
      const externalId = issueId(id);
      await assertInScope(externalId);
      const commentId = opts?.key !== undefined ? await commentIdFor(opts.key) : undefined;
      const data = await gql<{ commentCreate: { comment: { id: string } } }>(
        `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }`,
        { input: { issueId: externalId, body, ...(commentId !== undefined ? { id: commentId } : {}) } },
        "post comment",
      );
      return { id: data.commentCreate.comment.id };
    },

    listStatuses,

    async getStatus(id) {
      const externalId = issueId(id);
      const result = await gqlResult<{ issue: { state: GqlState; team: { id: string }; project: { id: string } | null } | null }>(
        `query($id: String!) { issue(id: $id) { state { id name type } team { id } project { id } } }`,
        { id: externalId },
        "get status",
      );
      const issue = result.data?.issue;
      if (!issue) {
        if (rateLimited(result.errors)) throw new TicketApiError("Linear get status failed: graphql error", null, true);
        // Linear answers an unknown issue with an "Entity not found" error rather than a null issue.
        if (notFoundOnly(result.errors)) throw new TicketApiError("Linear get status failed: not found", 404, false);
        throw new TicketApiError("Linear get status failed: graphql error", null, false);
      }
      if (!inScope(issue)) throw new TicketApiError("Linear get status failed: out of scope", 404, false);
      return { id: issue.state.id, name: issue.state.name, type: statusType(issue.state.type) };
    },

    async setStatus(id, statusId) {
      const externalId = issueId(id);
      if (!(await listStatuses()).some((s) => s.id === statusId)) throw new ChangeRefusedError("That status isn't one of this team's.");
      await assertInScope(externalId);
      const data = await gql<{ issueUpdate: { success: boolean } }>(
        `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
        { id: externalId, input: { stateId: statusId } },
        "set status",
      );
      if (!data.issueUpdate.success) throw new TicketApiError("Linear set status failed: not applied", null, false);
    },

    async hasComment(id, key) {
      const externalId = issueId(id);
      const commentId = await commentIdFor(key);
      const result = await gqlResult<{ comment: { id: string; issue?: { id: string } | null } | null }>(
        `query($id: String!) { comment(id: $id) { id issue { id } } }`,
        { id: commentId },
        "find comment",
      );
      const comment = result.data?.comment;
      if (comment) return comment.issue?.id === externalId ? { id: comment.id } : null;
      // Linear answers an unknown comment with an "Entity not found" error rather than a null comment.
      if (!rateLimited(result.errors) && notFoundOnly(result.errors)) return null;
      throw new TicketApiError("Linear find comment failed: graphql error", null, rateLimited(result.errors));
    },

    async addLabel(id, label) {
      const externalId = issueId(id);
      await assertInScope(externalId);
      const lid = (await labelId(label, true))!;
      await gql(`mutation($id: String!, $labelId: String!) { issueAddLabel(id: $id, labelId: $labelId) { success } }`, { id: externalId, labelId: lid }, "add label");
    },

    async removeLabel(id, label) {
      const externalId = issueId(id);
      await assertInScope(externalId);
      const lid = await labelId(label, false);
      if (!lid) return; // label does not exist, so it is already gone
      await gql(`mutation($id: String!, $labelId: String!) { issueRemoveLabel(id: $id, labelId: $labelId) { success } }`, { id: externalId, labelId: lid }, "remove label");
    },

    async findTicket(key) {
      const trimmed = key.trim();
      if (!ISSUE_KEY.test(trimmed)) return null;
      const result = await gqlResult<{ issue: GqlIssue | null }>(
        `query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} ${COMMENT_FIELDS} } }`,
        { id: trimmed.toUpperCase() },
        "find issue",
      );
      const issue = result.data?.issue;
      if (!issue) {
        // Linear answers an unknown key with an "Entity not found" error rather than a null issue.
        const notFound = !result.errors?.length || result.errors.every((e) => /not found/i.test(e.message ?? ""));
        if (notFound) return null;
        throw new Error("Linear find issue failed: graphql error");
      }
      return inScope(issue) ? toTicket(issue) : null;
    },

    async listTickets(filters) {
      const filter = listFilter(filters);
      if (!filter) return [];
      const first = listLimit(filters.limit);
      type Data = { issues: { nodes: GqlIssue[] } };
      // By priority, Linear sorts on the server, so the limit takes the most urgent tickets rather than
      // the most recently updated ones. `sort` can't be combined with `orderBy`.
      const data =
        filters.sort === "priority"
          ? await gql<Data>(
              `query($first: Int!, $filter: IssueFilter, $sort: [IssueSortInput!]) { issues(first: $first, filter: $filter, sort: $sort) { nodes { ${ISSUE_FIELDS} } } }`,
              { first, filter, sort: [{ priority: { order: "Ascending", noPriorityFirst: false } }] },
              "list issues",
            )
          : await gql<Data>(
              `query($first: Int!, $filter: IssueFilter) { issues(first: $first, filter: $filter, orderBy: updatedAt) { nodes { ${ISSUE_FIELDS} } } }`,
              { first, filter },
              "list issues",
            );
      const tickets = data.issues.nodes.filter(inScope).map(toTicket);
      // A safety net for the server's order: urgent first, no priority last. Array.sort is stable.
      if (filters.sort === "priority") tickets.sort((a, b) => priorityRank(a.planning.priority) - priorityRank(b.planning.priority));
      return tickets;
    },

    async listPlanning(): Promise<PlanningOptions> {
      const cycleFilter = { endsAt: { gt: new Date().toISOString() } };
      type Data = { project?: GqlProject | null; team: { projects?: { nodes: GqlProject[] }; cycles: { nodes: GqlCycle[] }; labels: { nodes: Array<{ name: string }> } } };
      // A project-scoped Phil project asks for its own project directly, so it never sees the team's others.
      const data =
        projectId !== undefined
          ? await gql<Data>(PROJECT_PLANNING_QUERY, { teamId, projectId, cycleFilter }, "list planning")
          : await gql<Data>(TEAM_PLANNING_QUERY, { teamId, cycleFilter }, "list planning");
      const projects =
        projectId !== undefined
          ? data.project && data.project.id === projectId
            ? [data.project]
            : []
          : (data.team.projects?.nodes ?? []).filter((p) => !p.completedAt && !p.canceledAt);

      const cycles = [...data.team.cycles.nodes].sort((a, b) => a.number - b.number);
      const current = cycles.find((c) => c.isActive);
      const upcoming = cycles.filter((c) => !c.isActive).slice(0, UPCOMING_CYCLES);

      return {
        projects: projects.map((p) => ({ id: p.id, name: p.name, milestones: (p.projectMilestones?.nodes ?? []).map((m) => ({ id: m.id, name: m.name })) })),
        cycles: [...(current ? [current] : []), ...upcoming].map((c) => ({
          id: c.id,
          name: cycleName(c),
          number: c.number,
          startsAt: c.startsAt,
          endsAt: c.endsAt,
          current: c.isActive,
        })),
        milestones: [],
        labels: [...new Set(data.team.labels.nodes.map((l) => l.name))],
      };
    },

    async validateChanges(id, changes) {
      await resolveChanges(id, changes);
    },

    async updateTicket(id, changes) {
      const input = await resolveChanges(id, changes);
      const data = await gql<{ issueUpdate: { success: boolean; issue: GqlIssue | null } }>(
        `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} ${COMMENT_FIELDS} } } }`,
        { id: issueId(id), input },
        "update issue",
      );
      const issue = data.issueUpdate.issue;
      if (!data.issueUpdate.success || !issue) throw new Error("Linear update issue failed: not applied");
      // Checked again on the result: a ticket moved out of scope meanwhile is not handed back as ours.
      if (!inScope(issue)) throw new TicketApiError("issue out of scope", 404, false);
      return toTicket(issue);
    },
  };
}
