import type { Env } from "../env";
import { isMention } from "./mention";
import {
  BadSignatureError,
  ChangeRefusedError,
  changeLabels,
  httpStatusRetryable,
  listLimit,
  MissingDeliveryError,
  refuseLocally,
  refusePhilLabel,
  TicketApiError,
  UnsupportedError,
  type Ticket,
  type TicketAdapter,
  type TicketChanges,
  type TicketComment,
  type TicketEvent,
  type TicketFilters,
  type PrEvent,
  type TicketStatus,
} from "./types";

export { BadSignatureError, MissingDeliveryError };

const API = "https://api.github.com";

// ---------- webhooks ----------

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** HMAC-SHA256 check via Web Crypto; `subtle.verify` compares in constant time. */
async function verifySignature(body: string, header: string | null, secret: string): Promise<boolean> {
  if (!header?.startsWith("sha256=")) return false;
  const expected = hexToBytes(header.slice("sha256=".length));
  if (!expected) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, expected, new TextEncoder().encode(body));
}

type GhUser = { id: number; login: string; type: string };
type GhIssue = {
  number: number;
  title: string;
  html_url: string;
  pull_request?: unknown;
  user?: GhUser | null;
  author_association?: string;
};

// Author associations that may make Phil work. CONTRIBUTOR, FIRST_TIME_CONTRIBUTOR, FIRST_TIMER,
// MANNEQUIN and NONE (anyone on a public repo) may not.
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const SIMPLE_ISSUE_ACTIONS: Record<string, TicketEvent["kind"]> = {
  labeled: "labeled",
  unlabeled: "unlabeled",
  closed: "closed",
  reopened: "reopened",
  edited: "edited",
};

/** A `pull_request` `closed` on a branch Phil pushed (`phil/…`); any other pull request event is null. */
function parsePullRequest(payload: { action?: string; pull_request?: { number?: number; html_url?: string; merged?: boolean; head?: { ref?: string } }; repository?: { full_name?: string } }, deliveryId: string): PrEvent | null {
  const pr = payload.pull_request;
  const branch = pr?.head?.ref;
  if (payload.action !== "closed" || !pr || !payload.repository?.full_name) return null;
  if (typeof branch !== "string" || !branch.startsWith("phil/")) return null;
  if (typeof pr.number !== "number" || typeof pr.html_url !== "string") return null;
  return { kind: "pr_closed", deliveryId, repo: payload.repository.full_name.toLowerCase(), prNumber: pr.number, prUrl: pr.html_url, merged: pr.merged === true, branch };
}

/**
 * Verifies and maps a GitHub webhook to a TicketEvent, or to a PrEvent for a Phil pull request that was
 * closed. Returns null for events Phil does not act on (other pull request events, comments on pull
 * requests, unhandled actions). Throws BadSignatureError on a bad signature.
 */
export async function parseGithubWebhook(request: Request, secret: string, appSlug: string): Promise<TicketEvent | PrEvent | null> {
  const body = await request.text();
  if (!(await verifySignature(body, request.headers.get("X-Hub-Signature-256"), secret))) throw new BadSignatureError();

  const eventName = request.headers.get("X-GitHub-Event");
  // The dedup keys on the delivery ID, so an empty one would make every later such delivery a "repeat".
  const deliveryId = request.headers.get("X-GitHub-Delivery")?.trim();
  if (!deliveryId) throw new MissingDeliveryError();
  if (eventName === "pull_request") return parsePullRequest(JSON.parse(body), deliveryId);
  if (eventName !== "issues" && eventName !== "issue_comment") return null;

  const payload = JSON.parse(body) as {
    action: string;
    issue?: GhIssue;
    comment?: { id: number; body: string; user: GhUser; author_association?: string };
    label?: { name: string };
    repository?: { full_name: string };
    sender?: GhUser;
  };
  const { issue, repository } = payload;
  if (!issue || !repository || issue.pull_request) return null;

  const base = {
    deliveryId,
    // Lowercase, like the projects' GitHub refs, so routing ignores case.
    source: { kind: "github" as const, ref: repository.full_name.toLowerCase() },
    ticket: {
      externalId: String(issue.number),
      externalKey: `${repository.full_name}#${issue.number}`,
      url: issue.html_url,
      title: issue.title,
    },
  };
  const actorOf = (user: GhUser | undefined, association: string | undefined) => ({
    id: String(user?.id ?? ""),
    isBot: user?.type === "Bot",
    isPhil: user?.login === `${appSlug}[bot]`,
    trusted: association !== undefined && TRUSTED_ASSOCIATIONS.has(association),
  });

  if (eventName === "issue_comment") {
    if (payload.action !== "created" || !payload.comment) return null;
    const handles = ["phil", `${appSlug}[bot]`];
    return {
      ...base,
      kind: isMention(payload.comment.body, handles) ? "mention" : "commented",
      actor: actorOf(payload.comment.user, payload.comment.author_association),
      commentId: String(payload.comment.id),
      commentBody: payload.comment.body,
    };
  }

  const kind = SIMPLE_ISSUE_ACTIONS[payload.action];
  if (!kind) return null;
  return {
    ...base,
    kind,
    // Issues events carry no association for the sender, only the issue author's. Acting on someone
    // else's issue (labelling, closing, reopening, editing it) needs triage or write access, so a sender
    // who isn't the author is trusted; the author is trusted only through their association.
    actor: (() => {
      const actor = actorOf(payload.sender, issue.author_association);
      const byOther = payload.sender?.id !== undefined && issue.user?.id !== undefined && payload.sender.id !== issue.user.id;
      return { ...actor, trusted: actor.trusted || byOther };
    })(),
    ...(payload.label ? { label: payload.label.name } : {}),
  };
}

// ---------- app authentication ----------

function b64url(bytes: Uint8Array | string): string {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let bin = "";
  for (const b of data) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

/** Wraps a PKCS#1 RSAPrivateKey in a PKCS#8 PrivateKeyInfo, the only private key format Web Crypto imports. */
function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = [0x02, 0x01, 0x00];
  const rsaAlgorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octets = [0x04, ...derLength(pkcs1.length)];
  const innerLength = version.length + rsaAlgorithm.length + octets.length + pkcs1.length;
  const header = [0x30, ...derLength(innerLength), ...version, ...rsaAlgorithm, ...octets];
  const out = new Uint8Array(header.length + pkcs1.length);
  out.set(header);
  out.set(pkcs1, header.length);
  return out;
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const label = /-----BEGIN ([A-Z ]+)-----/.exec(pem)?.[1];
  if (label !== "PRIVATE KEY" && label !== "RSA PRIVATE KEY") throw new Error("GITHUB_APP_PRIVATE_KEY must be a PEM RSA private key");
  const b64 = pem.replace(/-----(BEGIN|END) [A-Z ]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const pkcs8 = label === "RSA PRIVATE KEY" ? pkcs1ToPkcs8(der) : der;
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

async function appJwt(appId: string, privateKeyPem: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  // iat is backdated 60s for clock drift; GitHub caps the lifetime at 10 minutes.
  const signingInput = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: appId }))}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", await importPrivateKey(privateKeyPem), new TextEncoder().encode(signingInput));
  return `${signingInput}.${b64url(new Uint8Array(signature))}`;
}

// Per-isolate cache of installation tokens, keyed by app and repo.
const tokenCache = new Map<string, { token: string; expiresAt: number }>();
const TOKEN_REFRESH_MARGIN_MS = 60_000;

export function clearInstallationTokenCache(): void {
  tokenCache.clear();
}

// ---------- API adapter ----------

type GhIssueFull = GhIssue & {
  body?: string | null;
  state: string;
  repository_url?: string;
  labels?: Array<string | { name?: string }>;
  milestone?: { number: number; title: string } | null;
  updated_at?: string;
};

// Filters GitHub issues have no counterpart for, in the order they are checked.
const UNSUPPORTED_FILTERS = ["priority", "status", "projectId", "cycleId", "dueBefore"] as const satisfies ReadonlyArray<keyof TicketFilters>;
// Changes GitHub issues have no field for; milestone and labels are the ones it carries.
const UNSUPPORTED_CHANGES = ["priority", "projectId", "cycleId", "dueDate"] as const satisfies ReadonlyArray<keyof TicketChanges>;
// `#12`, `12`, or `owner/repo#12`.
const ISSUE_KEY = /^(?:([\w.-]+\/[\w.-]+))?#?(\d+)$/;

type GhComment = { id: number; body: string; created_at: string; user: { id: number; type: string }; author_association?: string };

const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;

function issueNumber(externalId: string): string {
  if (!/^\d+$/.test(externalId)) throw new Error("invalid issue number");
  return externalId;
}

/** Drops search qualifiers (anything with a colon) and boolean operators, so free text cannot widen the query. */
export function sanitizeSearchText(text: string): string {
  return text
    .split(/\s+/)
    .filter((token) => token && !token.includes(":") && !/^(OR|AND|NOT)$/.test(token))
    .join(" ");
}

/** The GitHub App is not installed on the repo (the installation lookup returned 404). */
export class NotInstalledError extends TicketApiError {
  constructor(repo: string) {
    // Not retryable: nothing changes until someone installs the app.
    super(`The Phil GitHub app isn't installed on ${repo}`, 404, false);
    this.name = "NotInstalledError";
  }
}

export type GithubApiInit = { method?: string; body?: unknown; headers?: Record<string, string>; redirect?: "follow" | "manual" };

/**
 * The installation-token client for one repo, shared by the ticket adapter and the code reader so both
 * authenticate the same way and share one token cache.
 */
export function githubRepoApi(
  env: Env,
  repo: string,
  fetchImpl: typeof fetch = fetch,
): {
  api: (path: string, init?: GithubApiInit) => Promise<Response>;
  expectOk: (response: Response, what: string) => Promise<Response>;
  installationToken: () => Promise<string>;
} {
  if (!REPO_PATTERN.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) throw new Error("invalid repo");
  const repoName = repo.split("/")[1];
  const headersBase = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "phil-factory" };

  async function send(url: string, token: string, init: GithubApiInit = {}): Promise<Response> {
    return fetchImpl(url, {
      method: init.method ?? "GET",
      headers: { ...headersBase, ...init.headers, Authorization: `Bearer ${token}`, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      ...(init.redirect ? { redirect: init.redirect } : {}),
    });
  }

  async function expectOk(response: Response, what: string): Promise<Response> {
    if (!response.ok) {
      // A 403 is a rate limit (worth retrying) only when GitHub says so; otherwise it is a refusal.
      const limited = response.status === 403 && (response.headers.get("retry-after") !== null || response.headers.get("x-ratelimit-remaining") === "0");
      throw new TicketApiError(`GitHub ${what} failed: ${response.status}`, response.status, limited || httpStatusRetryable(response.status));
    }
    return response;
  }

  async function installationToken(): Promise<string> {
    const cacheKey = `${env.GITHUB_APP_ID}:${repo}`;
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) return cached.token;

    const jwt = await appJwt(env.GITHUB_APP_ID, await env.GITHUB_APP_PRIVATE_KEY.get());
    const lookup = await send(`${API}/repos/${repo}/installation`, jwt);
    if (lookup.status === 404) throw new NotInstalledError(repo);
    const installation = (await (await expectOk(lookup, "installation lookup")).json()) as { id: number };
    const granted = (await (
      await expectOk(await send(`${API}/app/installations/${installation.id}/access_tokens`, jwt, { method: "POST", body: { repositories: [repoName] } }), "installation token request")
    ).json()) as { token: string; expires_at: string };
    tokenCache.set(cacheKey, { token: granted.token, expiresAt: Date.parse(granted.expires_at) });
    return granted.token;
  }

  async function api(path: string, init: GithubApiInit = {}): Promise<Response> {
    return send(`${API}${path}`, await installationToken(), init);
  }

  return { api, expectOk, installationToken };
}

/** An installation token for one repo (cached per isolate, like the adapter's). Throws NotInstalledError if the app isn't installed. */
export function installationToken(env: Env, repo: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  return githubRepoApi(env, repo, fetchImpl).installationToken();
}

const OPEN: TicketStatus = { id: "open", name: "Open", type: "unstarted" };
const CLOSED: TicketStatus = { id: "closed", name: "Closed", type: "completed" };

const syncMarker = (key: string) => `<!-- phil-sync:${key} -->`;

export function githubAdapter(env: Env, repo: string, fetchImpl: typeof fetch = fetch): TicketAdapter {
  const { api, expectOk } = githubRepoApi(env, repo, fetchImpl);

  const toTicket = (issue: GhIssueFull, comments: TicketComment[] = []): Ticket => ({
    externalId: String(issue.number),
    externalKey: `${repo}#${issue.number}`,
    url: issue.html_url,
    title: issue.title,
    body: issue.body ?? "",
    labels: (issue.labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter(Boolean),
    state: issue.state === "closed" ? "closed" : "open",
    author: issue.user?.login || "unknown",
    comments,
    planning: {
      status: issue.state ?? null,
      priority: null,
      estimate: null,
      dueDate: null,
      project: null,
      milestone: issue.milestone ? { id: String(issue.milestone.number), name: issue.milestone.title } : null,
      cycle: null,
      updatedAt: issue.updated_at ?? "",
    },
  });

  const toComment = (c: GhComment): TicketComment => ({
    id: String(c.id),
    author: { id: String(c.user.id), isBot: c.user.type === "Bot" },
    body: c.body,
    createdAt: c.created_at,
    // The same rule as for events: only the repo's people shape what Phil builds.
    trusted: c.author_association !== undefined && TRUSTED_ASSOCIATIONS.has(c.author_association),
  });

  // Keep only issues that belong to this repo (search can return others) and are not pull requests.
  const withoutPullRequests = (issues: GhIssueFull[]) =>
    issues.filter((i) => !i.pull_request && i.repository_url?.toLowerCase().endsWith(`/repos/${repo}`.toLowerCase())).map((i) => toTicket(i));

  async function fetchTicket(externalId: string): Promise<Ticket> {
    const issue = (await (await expectOk(await api(`/repos/${repo}/issues/${externalId}`), "get issue")).json()) as GhIssueFull;
    const comments = (await (await expectOk(await api(`/repos/${repo}/issues/${externalId}/comments?per_page=100`), "list comments")).json()) as GhComment[];
    return toTicket(issue, comments.map(toComment));
  }

  async function addLabels(externalId: string, labels: string[]): Promise<void> {
    await expectOk(await api(`/repos/${repo}/issues/${externalId}/labels`, { method: "POST", body: { labels } }), "add label");
  }

  async function removeLabel(externalId: string, label: string): Promise<void> {
    const response = await api(`/repos/${repo}/issues/${externalId}/labels/${encodeURIComponent(label)}`, { method: "DELETE" });
    if (response.status === 404) return; // already gone
    await expectOk(response, "remove label");
  }

  /**
   * Proves the issue is this repo's and every milestone and label the changes name exists in it, with no
   * writes. Returns the labels by their repo names, since adding a label GitHub doesn't know creates it.
   */
  async function resolveChanges(id: string, changes: TicketChanges): Promise<{ externalId: string; addLabels: string[]; removeLabels: string[] }> {
    const externalId = issueNumber(id);
    for (const name of UNSUPPORTED_CHANGES) {
      if (changes[name] !== undefined) throw new UnsupportedError(`${name} isn't available on GitHub`);
    }
    refuseLocally(changes);

    const response = await api(`/repos/${repo}/issues/${externalId}`);
    if (response.status === 404 || response.status === 410) throw new ChangeRefusedError("That ticket isn't in this project.");
    const issue = (await (await expectOk(response, "get issue")).json()) as GhIssueFull;
    if (issue.pull_request || !issue.repository_url?.toLowerCase().endsWith(`/repos/${repo}`.toLowerCase())) {
      throw new ChangeRefusedError("That ticket isn't in this project.");
    }

    if (changes.milestoneId !== undefined && changes.milestoneId !== null) {
      const refused = new ChangeRefusedError("That milestone isn't in this repo.");
      if (!/^\d+$/.test(changes.milestoneId)) throw refused;
      const found = await api(`/repos/${repo}/milestones/${changes.milestoneId}`);
      if (found.status === 404 || found.status === 410) throw refused;
      const milestone = (await (await expectOk(found, "get milestone")).json()) as { number: number; state: string };
      if (milestone.state !== "open" || String(milestone.number) !== changes.milestoneId) throw refused;
    }

    // GitHub matches label names without regard to case; the answer carries the repo's own spelling.
    const repoLabels = async (names: string[] | undefined) => {
      const out: string[] = [];
      for (const name of changeLabels(names)) {
        const found = await api(`/repos/${repo}/labels/${encodeURIComponent(name)}`);
        const refused = new ChangeRefusedError(`There's no label named ${name}.`);
        if (found.status === 404) throw refused;
        const label = (await (await expectOk(found, "get label")).json()) as unknown;
        // Only the label asked for counts: anything else (a list, another endpoint's object, another
        // name) would put a name nobody chose into the write, and adding an unknown label creates it.
        const labelName = label !== null && typeof label === "object" && !Array.isArray(label) ? (label as { name?: unknown }).name : undefined;
        if (typeof labelName !== "string" || labelName.toLowerCase() !== name.toLowerCase()) throw refused;
        refusePhilLabel(labelName);
        out.push(labelName);
      }
      return out;
    };
    return { externalId, addLabels: await repoLabels(changes.addLabels), removeLabels: await repoLabels(changes.removeLabels) };
  }

  return {
    async getTicket(id) {
      return fetchTicket(issueNumber(id));
    },

    async searchTickets(text, opts) {
      const q = encodeURIComponent(`${sanitizeSearchText(text)} repo:${repo} is:issue${opts.includeClosed ? "" : " is:open"}`);
      const result = (await (await expectOk(await api(`/search/issues?q=${q}&per_page=${opts.limit}`), "search issues")).json()) as { items: GhIssueFull[] };
      return withoutPullRequests(result.items);
    },

    async recentOpenTickets(limit) {
      const issues = (await (
        await expectOk(await api(`/repos/${repo}/issues?state=open&sort=updated&per_page=${limit}`), "list issues")
      ).json()) as GhIssueFull[];
      return withoutPullRequests(issues);
    },

    async createTicket(input) {
      const issue = (await (await expectOk(await api(`/repos/${repo}/issues`, { method: "POST", body: input }), "create issue")).json()) as GhIssueFull;
      return toTicket(issue);
    },

    async postComment(id, body, opts) {
      const externalId = issueNumber(id);
      const text = opts?.key !== undefined ? `${body}\n\n${syncMarker(opts.key)}` : body;
      const created = (await (
        await expectOk(await api(`/repos/${repo}/issues/${externalId}/comments`, { method: "POST", body: { body: text } }), "post comment")
      ).json()) as { id: number };
      return { id: String(created.id) };
    },

    async listStatuses() {
      return [{ ...OPEN }, { ...CLOSED }];
    },

    async getStatus(id) {
      const externalId = issueNumber(id);
      const issue = (await (await expectOk(await api(`/repos/${repo}/issues/${externalId}`), "get status")).json()) as GhIssueFull;
      return { ...(issue.state === "closed" ? CLOSED : OPEN) };
    },

    async setStatus(id, statusId) {
      const externalId = issueNumber(id);
      if (statusId !== OPEN.id && statusId !== CLOSED.id) throw new ChangeRefusedError("GitHub tickets are either open or closed.");
      const body = statusId === CLOSED.id ? { state: "closed", state_reason: "completed" } : { state: "open" };
      await expectOk(await api(`/repos/${repo}/issues/${externalId}`, { method: "PATCH", body }), "set status");
    },

    async hasComment(id, key, since) {
      const externalId = issueNumber(id);
      const params = new URLSearchParams({ since: new Date(since).toISOString(), per_page: "100" });
      const comments = (await (await expectOk(await api(`/repos/${repo}/issues/${externalId}/comments?${params}`), "find comment")).json()) as Array<{
        id: number;
        body?: string;
        user?: { login?: string; type?: string } | null;
      }>;
      const marker = syncMarker(key);
      // The marker is public text anyone can paste, so only a comment Phil's app posted counts.
      const phil = `${env.GITHUB_APP_SLUG}[bot]`;
      const found = comments.find((c) => c.user?.type === "Bot" && c.user.login === phil && c.body?.includes(marker));
      return found ? { id: String(found.id) } : null;
    },

    async addLabel(id, label) {
      await addLabels(issueNumber(id), [label]);
    },

    async removeLabel(id, label) {
      await removeLabel(issueNumber(id), label);
    },

    async findTicket(key) {
      const match = ISSUE_KEY.exec(key.trim());
      // Another repo's issue is out of scope, even if the installation could read it.
      if (!match || (match[1] !== undefined && match[1].toLowerCase() !== repo.toLowerCase())) return null;
      const number = match[2];
      const response = await api(`/repos/${repo}/issues/${number}`);
      if (response.status === 404 || response.status === 410) return null;
      const issue = (await (await expectOk(response, "get issue")).json()) as GhIssueFull;
      if (issue.pull_request) return null;
      if (issue.repository_url !== undefined && !issue.repository_url.toLowerCase().endsWith(`/repos/${repo}`.toLowerCase())) return null;
      const comments = (await (await expectOk(await api(`/repos/${repo}/issues/${number}/comments?per_page=100`), "list comments")).json()) as GhComment[];
      return toTicket(issue, comments.map(toComment));
    },

    async listTickets(filters) {
      for (const name of UNSUPPORTED_FILTERS) {
        if (filters[name] !== undefined) throw new UnsupportedError(`${name} isn't available on GitHub`);
      }
      // GitHub has no priority, so "priority" falls back to the most-recently-updated order.
      const params = new URLSearchParams({ state: "open", sort: "updated", per_page: String(listLimit(filters.limit)) });
      if (filters.milestoneId !== undefined) {
        // "none" is GitHub's own filter value for issues in no milestone.
        if (filters.milestoneId !== "none" && !/^\d+$/.test(filters.milestoneId)) throw new Error("invalid milestone");
        params.set("milestone", filters.milestoneId);
      }
      if (filters.label !== undefined) params.set("labels", filters.label);
      const issues = (await (await expectOk(await api(`/repos/${repo}/issues?${params}`), "list issues")).json()) as GhIssueFull[];
      return withoutPullRequests(issues);
    },

    async listPlanning() {
      const milestones = (await (
        await expectOk(await api(`/repos/${repo}/milestones?state=open&per_page=100`), "list milestones")
      ).json()) as Array<{ number: number; title: string }>;
      const labels = (await (await expectOk(await api(`/repos/${repo}/labels?per_page=100`), "list labels")).json()) as Array<{ name: string }>;
      return {
        projects: [],
        cycles: [],
        milestones: milestones.map((m) => ({ id: String(m.number), name: m.title })),
        labels: labels.map((l) => l.name),
      };
    },

    async validateChanges(id, changes) {
      await resolveChanges(id, changes);
    },

    async updateTicket(id, changes) {
      const resolved = await resolveChanges(id, changes);
      const { externalId } = resolved;
      if (changes.milestoneId !== undefined) {
        const milestone = changes.milestoneId === null ? null : Number(changes.milestoneId);
        await expectOk(await api(`/repos/${repo}/issues/${externalId}`, { method: "PATCH", body: { milestone } }), "set milestone");
      }
      if (resolved.addLabels.length) await addLabels(externalId, resolved.addLabels);
      for (const label of resolved.removeLabels) await removeLabel(externalId, label);
      return fetchTicket(externalId);
    },
  };
}
