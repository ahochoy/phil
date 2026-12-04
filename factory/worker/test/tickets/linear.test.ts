import { beforeEach, describe, expect, test } from "vitest";
import type { Env } from "../../src/env";
import {
  commentIdFor,
  clearLinearActorCache,
  clearLinearTokenCache,
  linearAccessToken,
  linearActorTrusted,
  linearAdapter,
  linearIssueRef,
  parseLinearWebhook,
} from "../../src/tickets/linear";
import { BadSignatureError, ChangeRefusedError, TicketApiError, isRetryable } from "../../src/tickets/types";
import commentByApp from "../fixtures/linear/comment_by_app.json";
import commentMention from "../fixtures/linear/comment_mention.json";
import commentMentionById from "../fixtures/linear/comment_mention_by_id.json";
import commentPlain from "../fixtures/linear/comment_plain.json";
import issueClosed from "../fixtures/linear/issue_closed.json";
import issueCreatedWithPhil from "../fixtures/linear/issue_created_with_phil.json";
import issueDescriptionEdited from "../fixtures/linear/issue_description_edited.json";
import issueLabelAdded from "../fixtures/linear/issue_label_added.json";
import issueLabelRemoved from "../fixtures/linear/issue_label_removed.json";
import issueMoved from "../fixtures/linear/issue_moved.json";
import issueRemoved from "../fixtures/linear/issue_removed.json";
import issueReopened from "../fixtures/linear/issue_reopened.json";

const SECRET = "test-linear-secret";
const APP_USER = "44444444-4444-4444-8444-444444444444";
const TEAM = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const ISSUE = "33333333-3333-4333-8333-333333333333";
const OTHER_TEAM = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sign(body: string, secret = SECRET): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
}

async function webhook(
  payload: Record<string, unknown>,
  opts: { signature?: string; delivery?: string | null; timestamp?: number } = {},
): Promise<Request> {
  const body = JSON.stringify({ ...payload, webhookTimestamp: opts.timestamp ?? Date.now() });
  const headers: Record<string, string> = { "Linear-Signature": opts.signature ?? (await sign(body)) };
  if (opts.delivery !== null) headers["Linear-Delivery"] = opts.delivery ?? "delivery-1";
  return new Request("https://factory.test/webhooks/linear", { method: "POST", headers, body });
}

const RESOLVED = {
  teamId: TEAM,
  projectId: PROJECT as string | undefined,
  identifier: "ENG-123",
  url: "https://linear.app/acme/issue/ENG-123/crash-on-empty-input",
  title: "Crash on empty input",
};
const resolver = (override: Partial<typeof RESOLVED> = {}) => async () => ({ ...RESOLVED, ...override });

describe("parseLinearWebhook", () => {
  test("a bad Linear-Signature throws BadSignatureError", async () => {
    const request = await webhook(issueClosed, { signature: await sign("something else") });
    await expect(parseLinearWebhook(request, SECRET, APP_USER)).rejects.toBeInstanceOf(BadSignatureError);
  });

  test("a missing or non-hex signature throws BadSignatureError", async () => {
    const body = JSON.stringify({ ...issueClosed, webhookTimestamp: Date.now() });
    const missing = new Request("https://factory.test/w", { method: "POST", headers: { "Linear-Delivery": "d" }, body });
    await expect(parseLinearWebhook(missing, SECRET, APP_USER)).rejects.toBeInstanceOf(BadSignatureError);
    const junk = await webhook(issueClosed, { signature: "not-hex" });
    await expect(parseLinearWebhook(junk, SECRET, APP_USER)).rejects.toBeInstanceOf(BadSignatureError);
  });

  test("a webhook older than 60 seconds (webhookTimestamp) is rejected", async () => {
    const stale = await webhook(issueClosed, { timestamp: Date.now() - 61_000 });
    await expect(parseLinearWebhook(stale, SECRET, APP_USER)).rejects.toBeInstanceOf(BadSignatureError);
    const future = await webhook(issueClosed, { timestamp: Date.now() + 61_000 });
    await expect(parseLinearWebhook(future, SECRET, APP_USER)).rejects.toBeInstanceOf(BadSignatureError);
    const fresh = await webhook(issueClosed, { timestamp: Date.now() - 30_000 });
    await expect(parseLinearWebhook(fresh, SECRET, APP_USER)).resolves.not.toBeNull();
  });

  test("a missing Linear-Delivery header throws BadSignatureError", async () => {
    const request = await webhook(issueClosed, { delivery: null });
    await expect(parseLinearWebhook(request, SECRET, APP_USER)).rejects.toBeInstanceOf(BadSignatureError);
  });

  test("Comment create with @phil is a mention (issue resolved through resolveIssue)", async () => {
    const event = await parseLinearWebhook(await webhook(commentMention), SECRET, APP_USER, resolver());
    expect(event).toEqual({
      deliveryId: "delivery-1",
      kind: "mention",
      source: { kind: "linear", ref: PROJECT, parentRef: TEAM },
      ticket: {
        externalId: ISSUE,
        externalKey: "ENG-123",
        url: "https://linear.app/acme/issue/ENG-123/crash-on-empty-input",
        title: "Crash on empty input",
      },
      // Provisionally untrusted: guests and integrations can comment too, so the route looks the actor up.
      actor: { id: "55555555-5555-4555-8555-555555555555", isBot: false, isPhil: false, trusted: false },
      commentId: "88888888-8888-4888-8888-888888888801",
      commentBody: "@phil please take a look at this",
    });
  });

  test("a mention by the app user's display name is a mention (how Linear writes an app mention in the body)", async () => {
    const payload = { ...commentMention, data: { ...commentMention.data, body: "@philsoftwarefactory can you take a look at this?" } };
    const event = await parseLinearWebhook(await webhook(payload), SECRET, APP_USER, resolver(), ["philsoftwarefactory"]);
    expect(event?.kind).toBe("mention");
    // Without the handle it reads as an ordinary comment: `@phil` must be a whole word.
    const plain = await parseLinearWebhook(await webhook(payload, { delivery: "delivery-2" }), SECRET, APP_USER, resolver());
    expect(plain?.kind).toBe("commented");
  });

  test("a mention of the app user by id in bodyData is a mention", async () => {
    const event = await parseLinearWebhook(await webhook(commentMentionById), SECRET, APP_USER, resolver());
    expect(event?.kind).toBe("mention");
  });

  test("a comment without a mention is commented, and source.ref falls back to the team", async () => {
    const event = await parseLinearWebhook(await webhook(commentPlain), SECRET, APP_USER, resolver({ projectId: undefined }));
    expect(event?.kind).toBe("commented");
    expect(event?.source).toEqual({ kind: "linear", ref: TEAM, parentRef: TEAM });
  });

  test("a comment by the app user has isPhil true, even when it contains @phil", async () => {
    const event = await parseLinearWebhook(await webhook(commentByApp), SECRET, APP_USER, resolver());
    expect(event?.actor).toEqual({ id: APP_USER, isBot: true, isPhil: true, trusted: false });
    expect(event?.kind).toBe("mention");
  });

  test("a comment whose data.userId is the app user is isPhil even if actor.id differs", async () => {
    const payload = { ...commentByApp, actor: { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", type: "user" } };
    const event = await parseLinearWebhook(await webhook(payload), SECRET, APP_USER, resolver());
    expect(event?.actor.isPhil).toBe(true);
  });

  test("an empty appUserId is a configuration error, never isPhil false", async () => {
    await expect(parseLinearWebhook(await webhook(commentPlain), SECRET, "", resolver())).rejects.toThrow("LINEAR_APP_USER_ID is not configured");
  });

  test("a Comment with no issue fields and no resolver returns null", async () => {
    expect(await parseLinearWebhook(await webhook(commentMention), SECRET, APP_USER)).toBeNull();
  });

  test("a resolver that returns null makes the Comment return null", async () => {
    expect(await parseLinearWebhook(await webhook(commentMention), SECRET, APP_USER, async () => null)).toBeNull();
  });

  test("a resolver result with a non-UUID or empty teamId, or a non-UUID projectId, returns null", async () => {
    for (const bad of [{ teamId: "ENG" }, { teamId: "" }, { projectId: "not-a-uuid" }, { projectId: "" }]) {
      expect(await parseLinearWebhook(await webhook(commentMention), SECRET, APP_USER, resolver(bad))).toBeNull();
    }
  });

  test("the resolver receives the Comment's issueId, and is not called for a non-UUID issueId", async () => {
    const seen: string[] = [];
    await parseLinearWebhook(await webhook(commentMention), SECRET, APP_USER, async (id) => (seen.push(id), RESOLVED));
    expect(seen).toEqual([ISSUE]);

    const bad = { ...commentMention, data: { ...commentMention.data, issueId: "ENG-123\"} evil" } };
    const spy: string[] = [];
    const event = await parseLinearWebhook(await webhook(bad), SECRET, APP_USER, async (id) => (spy.push(id), RESOLVED));
    expect(event).toBeNull();
    expect(spy).toEqual([]);
  });

  test("when the payload carries the issue fields, they are used and the resolver is not called", async () => {
    const full = {
      ...commentMention,
      data: {
        ...commentMention.data,
        issue: { id: ISSUE, title: "From payload", identifier: "ENG-9", url: "https://linear.app/acme/issue/ENG-9", teamId: TEAM, projectId: null },
      },
    };
    const event = await parseLinearWebhook(await webhook(full), SECRET, APP_USER, async () => {
      throw new Error("resolver must not be called");
    });
    expect(event?.ticket).toEqual({ externalId: ISSUE, externalKey: "ENG-9", url: "https://linear.app/acme/issue/ENG-9", title: "From payload" });
    expect(event?.source).toEqual({ kind: "linear", ref: TEAM, parentRef: TEAM });
  });

  test("IssueLabel added phil is labeled", async () => {
    const event = await parseLinearWebhook(await webhook(issueLabelAdded), SECRET, APP_USER);
    expect(event?.kind).toBe("labeled");
    expect(event?.label).toBe("phil");
    expect(event?.source.ref).toBe(PROJECT);
  });

  test("an Issue created with the phil label is labeled phil, its actor untrusted until the route looks them up", async () => {
    const event = await parseLinearWebhook(await webhook(issueCreatedWithPhil), SECRET, APP_USER);
    expect(event).toEqual({
      deliveryId: "delivery-1",
      kind: "labeled",
      label: "phil",
      source: { kind: "linear", ref: PROJECT, parentRef: TEAM },
      ticket: {
        externalId: ISSUE,
        externalKey: "ENG-123",
        url: "https://linear.app/acme/issue/ENG-123/crash-on-empty-input",
        title: "Crash on empty input",
      },
      actor: { id: "55555555-5555-4555-8555-555555555555", isBot: false, isPhil: false, trusted: false },
    });
  });

  test("an Issue created without the phil label, or already closed, is ignored", async () => {
    const BUG_ID = "77777777-7777-4777-8777-777777777777";
    const unlabelled = {
      ...issueCreatedWithPhil,
      data: { ...issueCreatedWithPhil.data, labelIds: [BUG_ID], labels: [{ id: BUG_ID, name: "bug" }] },
    };
    expect(await parseLinearWebhook(await webhook(unlabelled), SECRET, APP_USER)).toBeNull();
    const closed = { ...issueCreatedWithPhil, data: { ...issueCreatedWithPhil.data, state: { type: "completed" } } };
    expect(await parseLinearWebhook(await webhook(closed), SECRET, APP_USER)).toBeNull();
  });

  test("Phil's own createTicket (an Issue created by the app user) is recognised as Phil", async () => {
    const byActor = { ...issueCreatedWithPhil, actor: { id: APP_USER, type: "user" } };
    expect((await parseLinearWebhook(await webhook(byActor), SECRET, APP_USER))?.actor.isPhil).toBe(true);
    // Even when the actor is reported differently (an OAuth app), the creator is the app user.
    const byCreator = {
      ...issueCreatedWithPhil,
      actor: { id: "oauth-client-1", type: "OauthClient" },
      data: { ...issueCreatedWithPhil.data, creatorId: APP_USER },
    };
    expect((await parseLinearWebhook(await webhook(byCreator), SECRET, APP_USER))?.actor.isPhil).toBe(true);
  });

  test("removing phil is unlabeled with label phil", async () => {
    const event = await parseLinearWebhook(await webhook(issueLabelRemoved), SECRET, APP_USER);
    expect(event?.kind).toBe("unlabeled");
    expect(event?.label).toBe("phil");
  });

  test("removing another label while phil remains returns null", async () => {
    const PHIL_ID = "66666666-6666-4666-8666-666666666666";
    const BUG_ID = "77777777-7777-4777-8777-777777777777";
    const payload = {
      ...issueLabelAdded,
      data: { ...issueLabelAdded.data, labelIds: [PHIL_ID], labels: [{ id: PHIL_ID, name: "phil" }] },
      updatedFrom: { labelIds: [PHIL_ID, BUG_ID] },
    };
    expect(await parseLinearWebhook(await webhook(payload), SECRET, APP_USER)).toBeNull();
  });

  test("a closing update that also adds a label is closed", async () => {
    const PHIL_ID = "66666666-6666-4666-8666-666666666666";
    const payload = {
      ...issueClosed,
      data: { ...issueClosed.data, labelIds: [PHIL_ID], labels: [{ id: PHIL_ID, name: "phil" }] },
      updatedFrom: { ...issueClosed.updatedFrom, labelIds: [] },
    };
    expect((await parseLinearWebhook(await webhook(payload), SECRET, APP_USER))?.kind).toBe("closed");
  });

  test("a reopening update that removes phil is reopened", async () => {
    const PHIL_ID = "66666666-6666-4666-8666-666666666666";
    const payload = { ...issueReopened, updatedFrom: { ...issueReopened.updatedFrom, labelIds: [PHIL_ID] } };
    expect((await parseLinearWebhook(await webhook(payload), SECRET, APP_USER))?.kind).toBe("reopened");
  });

  test("labeled outranks edited when both change", async () => {
    const payload = { ...issueLabelAdded, updatedFrom: { ...issueLabelAdded.updatedFrom, description: "old" } };
    expect((await parseLinearWebhook(await webhook(payload), SECRET, APP_USER))?.kind).toBe("labeled");
  });

  test("adding a label other than phil returns null", async () => {
    const other = { ...issueLabelAdded, data: { ...issueLabelAdded.data, labels: [{ id: "66666666-6666-4666-8666-666666666666", name: "feature" }] } };
    expect(await parseLinearWebhook(await webhook(other), SECRET, APP_USER)).toBeNull();
  });

  test("a Linear move from Todo to In Progress is moved with the new state", async () => {
    const event = await parseLinearWebhook(await webhook(issueMoved), SECRET, APP_USER);
    expect(event).toMatchObject({
      kind: "moved",
      status: { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3", name: "In Progress", type: "started" },
      actor: { id: "55555555-5555-4555-8555-555555555555", isBot: false, isPhil: false, trusted: false },
      ticket: { externalId: ISSUE, externalKey: "ENG-123" },
    });
    // A move made by an app is still parsed, flagged as a bot.
    const byApp = { ...issueMoved, actor: { ...issueMoved.actor, type: "application" } };
    expect(await parseLinearWebhook(await webhook(byApp), SECRET, APP_USER)).toMatchObject({ kind: "moved", actor: { isBot: true } });
    // The same state on both sides, or a known closed old state, is not a move.
    const same = { ...issueMoved, updatedFrom: { stateId: issueMoved.data.stateId } };
    expect(await parseLinearWebhook(await webhook(same), SECRET, APP_USER)).toBeNull();
    const noOld = { ...issueMoved, updatedFrom: { updatedAt: "x" } };
    expect(await parseLinearWebhook(await webhook(noOld), SECRET, APP_USER)).toBeNull();
    // Moved outranks labeled and edited.
    const both = { ...issueMoved, updatedFrom: { ...issueMoved.updatedFrom, description: "old" } };
    expect((await parseLinearWebhook(await webhook(both), SECRET, APP_USER))?.kind).toBe("moved");
  });

  test("a move into Done or Canceled is still closed, now carrying the state", async () => {
    const event = await parseLinearWebhook(await webhook(issueClosed), SECRET, APP_USER);
    expect(event).toMatchObject({ kind: "closed", status: { id: issueClosed.data.state.id, name: "Done", type: "completed" } });
  });

  test("an Issue remove is deleted", async () => {
    const event = await parseLinearWebhook(await webhook(issueRemoved), SECRET, APP_USER);
    expect(event).toMatchObject({
      kind: "deleted",
      ticket: { externalId: ISSUE, externalKey: "ENG-123" },
      source: { kind: "linear", ref: TEAM, parentRef: TEAM },
      actor: { id: "55555555-5555-4555-8555-555555555555", isBot: false, isPhil: false, trusted: false },
    });
    expect(event).not.toHaveProperty("status");
  });

  test("Issue update to a completed or canceled state is closed", async () => {
    const event = await parseLinearWebhook(await webhook(issueClosed), SECRET, APP_USER);
    expect(event?.kind).toBe("closed");
    const canceled = { ...issueClosed, data: { ...issueClosed.data, state: { ...issueClosed.data.state, type: "canceled" } } };
    expect((await parseLinearWebhook(await webhook(canceled), SECRET, APP_USER))?.kind).toBe("closed");
  });

  test("Issue update from a closed state back to an open one is reopened", async () => {
    const event = await parseLinearWebhook(await webhook(issueReopened), SECRET, APP_USER);
    expect(event?.kind).toBe("reopened");
  });

  test("a description change is edited", async () => {
    const event = await parseLinearWebhook(await webhook(issueDescriptionEdited), SECRET, APP_USER);
    expect(event?.kind).toBe("edited");
  });

  test("a move between two open states, and other event types, return null", async () => {
    const started = { ...issueClosed, data: { ...issueClosed.data, state: { type: "started" } }, updatedFrom: { stateId: "x" } };
    expect(await parseLinearWebhook(await webhook(started), SECRET, APP_USER)).toBeNull();
    expect(await parseLinearWebhook(await webhook({ ...issueClosed, type: "Project" }), SECRET, APP_USER)).toBeNull();
    expect(await parseLinearWebhook(await webhook({ ...commentPlain, action: "update" }), SECRET, APP_USER)).toBeNull();
  });

  test("deliveryId comes from Linear-Delivery", async () => {
    const event = await parseLinearWebhook(await webhook(issueClosed, { delivery: "abc-123" }), SECRET, APP_USER);
    expect(event?.deliveryId).toBe("abc-123");
  });
});

// --- Linear API ---

type Call = { method: string; url: URL; headers: Headers; text: string; json: { query: string; variables: Record<string, any> } | undefined };

function fakeEnv(): Env {
  return {
    LINEAR_CLIENT_ID: "client-id-1",
    LINEAR_APP_USER_ID: APP_USER,
    LINEAR_CLIENT_SECRET: { get: async () => "client-secret-1" },
    LINEAR_WEBHOOK_SECRET: { get: async () => SECRET },
  } as unknown as Env;
}

function makeFetch(handler: (call: Call) => unknown | undefined = () => undefined) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = new TextDecoder().decode(await request.arrayBuffer());
    let json: Call["json"];
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const call: Call = { method: request.method, url: new URL(request.url), headers: request.headers, text, json };
    calls.push(call);
    const custom = handler(call);
    if (custom instanceof Response) return custom;
    return new Response(JSON.stringify(custom ?? { errors: [{ message: "unexpected" }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, impl };
}

const SCOPE_QUERY_MARK = "issue(id: $id) { team { id } project { id } }";
const IN_SCOPE = { data: { issue: { team: { id: TEAM }, project: { id: PROJECT } } } };
const gqlCalls = (calls: Call[]) => calls.filter((c) => c.url.pathname === "/graphql");
const issueNode = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  identifier: `ENG-${n}`,
  title: `Issue ${n}`,
  description: `Body ${n}`,
  url: `https://linear.app/acme/issue/ENG-${n}`,
  state: { type: "started" },
  labels: { nodes: [{ name: "phil" }] },
  team: { id: TEAM },
  project: { id: PROJECT },
  creator: { name: "Ada Lovelace", displayName: "ada" },
  ...extra,
});

describe("linearAccessToken", () => {
  beforeEach(() => clearLinearTokenCache());

  test("requests an app-actor token with client credentials and caches it", async () => {
    const { calls, impl } = makeFetch(() => ({ access_token: "lin_oauth_fake", token_type: "Bearer", expires_in: 2591999, scope: "read write" }));
    expect(await linearAccessToken(fakeEnv(), impl)).toBe("lin_oauth_fake");
    expect(await linearAccessToken(fakeEnv(), impl)).toBe("lin_oauth_fake");
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("POST");
    expect(calls[0].url.href).toBe("https://api.linear.app/oauth/token");
    expect(calls[0].headers.get("content-type")).toContain("application/x-www-form-urlencoded");
    const form = new URLSearchParams(calls[0].text);
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("client_id")).toBe("client-id-1");
    expect(form.get("client_secret")).toBe("client-secret-1");
    expect(form.get("scope")).toBe("read,write");
  });

  test("a token within a minute of expiry is refreshed", async () => {
    let n = 0;
    const { calls, impl } = makeFetch(() => ({ access_token: `tok_${++n}`, expires_in: 30 }));
    await linearAccessToken(fakeEnv(), impl);
    expect(await linearAccessToken(fakeEnv(), impl)).toBe("tok_2");
    expect(calls).toHaveLength(2);
  });

  test("a failed token request throws with the status and no secrets", async () => {
    const { impl } = makeFetch(() => new Response("client-secret-1 leaked", { status: 400 }));
    const error = await linearAccessToken(fakeEnv(), impl).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/400/);
    expect((error as Error).message).not.toContain("client-secret-1");
  });
});

describe("linearAdapter", () => {
  const adapterFor = (impl: typeof fetch, scope: { teamId: string; projectId?: string } = { teamId: TEAM, projectId: PROJECT }) =>
    linearAdapter(fakeEnv(), "lin_oauth_fake", scope, impl);

  test("postComment sends commentCreate with variables and returns the id", async () => {
    const { calls, impl } = makeFetch((c) =>
      c.json!.query.includes(SCOPE_QUERY_MARK) ? IN_SCOPE : { data: { commentCreate: { success: true, comment: { id: "comment-1" } } } },
    );
    const result = await adapterFor(impl).postComment(ISSUE, "hello \"world\" }");
    expect(result).toEqual({ id: "comment-1" });
    const call = gqlCalls(calls).find((c) => c.json!.query.startsWith("mutation"))!;
    expect(call.url.origin).toBe("https://api.linear.app");
    expect(call.headers.get("authorization")).toBe("Bearer lin_oauth_fake");
    expect(call.json!.query).toContain("commentCreate");
    expect(call.json!.query).not.toContain("hello");
    expect(call.json!.variables).toEqual({ input: { issueId: ISSUE, body: "hello \"world\" }" } });
  });

  test("searchTickets sends searchIssues filtered to the project and open states, with the term as a variable", async () => {
    const { calls, impl } = makeFetch(() => ({ data: { searchIssues: { nodes: [issueNode(1)] } } }));
    const tickets = await adapterFor(impl).searchTickets('login") { id } evil: issues(', { limit: 5 });
    const call = gqlCalls(calls)[0];
    expect(call.json!.query).toContain("searchIssues");
    expect(call.json!.query).not.toContain("evil");
    expect(call.json!.variables).toEqual({
      term: 'login") { id } evil: issues(',
      first: 5,
      filter: { team: { id: { eq: TEAM } }, project: { id: { eq: PROJECT } }, state: { type: { nin: ["completed", "canceled"] } } },
    });
    expect(tickets[0]).toEqual({
      externalId: "00000000-0000-4000-8000-000000000001",
      externalKey: "ENG-1",
      url: "https://linear.app/acme/issue/ENG-1",
      title: "Issue 1",
      body: "Body 1",
      labels: ["phil"],
      state: "open",
      author: "Ada Lovelace",
      comments: [],
      planning: { status: null, priority: null, estimate: null, dueDate: null, project: { id: PROJECT, name: "" }, milestone: null, cycle: null, updatedAt: "" },
    });
    expect(call.json!.query).toContain("creator { name displayName }");
  });

  test("linear getTicket returns planning fields", async () => {
    const node = issueNode(1, {
      priority: 2,
      estimate: 3,
      dueDate: "2026-12-20",
      updatedAt: "2026-12-01T10:00:00Z",
      state: { name: "In Progress", type: "started" },
      project: { id: PROJECT, name: "Checkout" },
      projectMilestone: { id: "m-1", name: "Beta" },
      cycle: { id: "cy-1", number: 7, name: null },
    });
    const { calls, impl } = makeFetch(() => ({ data: { issue: node } }));
    const ticket = await adapterFor(impl).getTicket(ISSUE);
    expect(ticket.planning).toEqual({
      status: "In Progress",
      priority: 2,
      estimate: 3,
      dueDate: "2026-12-20",
      project: { id: PROJECT, name: "Checkout" },
      milestone: { id: "m-1", name: "Beta" },
      cycle: { id: "cy-1", name: "Cycle 7", number: 7 },
      updatedAt: "2026-12-01T10:00:00Z",
    });
    const query = gqlCalls(calls)[0].json!.query;
    for (const field of ["priority", "estimate", "dueDate", "updatedAt", "state { name type }", "project { id name }", "projectMilestone { id name }", "cycle { id number name }"]) {
      expect(query).toContain(field);
    }
  });

  test("linear findTicket by key returns null out of scope", async () => {
    const { calls, impl } = makeFetch(() => ({ data: { issue: issueNode(4, { team: { id: OTHER_TEAM } }) } }));
    const adapter = adapterFor(impl);
    expect(await adapter.findTicket("ENG-4")).toBeNull();
    const call = gqlCalls(calls)[0];
    expect(call.json!.variables).toEqual({ id: "ENG-4" });
    expect(call.json!.query).not.toContain("ENG-4");

    const inScope = makeFetch(() => ({ data: { issue: issueNode(4) } }));
    expect((await adapterFor(inScope.impl).findTicket("eng-4"))?.externalKey).toBe("ENG-4");

    // Linear answers an unknown key with an "Entity not found" error; a malformed key never reaches Linear.
    const missing = makeFetch(() => ({ errors: [{ message: "Entity not found: Issue" }] }));
    expect(await adapterFor(missing.impl).findTicket("ENG-999")).toBeNull();
    const bad = makeFetch();
    for (const key of ["", "ENG", "ENG-", 'ENG-1") { x', "12"]) expect(await adapterFor(bad.impl).findTicket(key)).toBeNull();
    expect(bad.calls).toHaveLength(0);
  });

  test("linear listTickets passes filters as variables and sorts by priority", async () => {
    const nodes = [issueNode(1, { priority: 0 }), issueNode(2, { priority: 2 }), issueNode(3, { priority: 1 }), issueNode(4, { team: { id: OTHER_TEAM }, priority: 1 })];
    const { calls, impl } = makeFetch(() => ({ data: { issues: { nodes } } }));
    const tickets = await adapterFor(impl).listTickets({ priority: 1, cycleId: "current", label: "bug", sort: "priority" });
    const call = gqlCalls(calls)[0];
    expect(call.json!.variables.first).toBe(20);
    expect(call.json!.variables.filter).toEqual({
      team: { id: { eq: TEAM } },
      project: { id: { eq: PROJECT } },
      state: { type: { nin: ["completed", "canceled"] } },
      priority: { eq: 1 },
      cycle: { isActive: { eq: true } },
      labels: { some: { name: { eqIgnoreCase: "bug" } } },
    });
    expect(call.json!.query).not.toContain("bug");
    // Sorted on the server, so the limit keeps the most urgent tickets; orderBy can't be combined with sort.
    expect(call.json!.variables.sort).toEqual([{ priority: { order: "Ascending", noPriorityFirst: false } }]);
    expect(call.json!.query).toContain("sort: $sort");
    expect(call.json!.query).toContain("$sort: [IssueSortInput!]");
    expect(call.json!.query).not.toContain("orderBy");
    expect(tickets.map((t) => t.planning.priority)).toEqual([1, 2, 0]);
  });

  test("linear listTickets without a priority sort orders by update and sends no sort", async () => {
    const { calls, impl } = makeFetch(() => ({ data: { issues: { nodes: [] } } }));
    await adapterFor(impl).listTickets({ sort: "updated" });
    await adapterFor(impl).listTickets({});
    for (const call of gqlCalls(calls)) {
      expect(call.json!.query).toContain("orderBy: updatedAt");
      expect(call.json!.query).not.toContain("sort:");
      expect(call.json!.variables).not.toHaveProperty("sort");
    }
  });

  test("linear listTickets maps the other filters and caps the limit", async () => {
    const { calls, impl } = makeFetch(() => ({ data: { issues: { nodes: [] } } }));
    const adapter = adapterFor(impl, { teamId: TEAM });
    await adapter.listTickets({ status: "In Review", projectId: "none", cycleId: "none", milestoneId: "m-1", dueBefore: "2026-12-31", limit: 500 });
    await adapter.listTickets({ projectId: PROJECT, cycleId: "cy-1" });
    const [first, second] = gqlCalls(calls);
    expect(first.json!.variables.first).toBe(50);
    expect(first.json!.variables.filter).toEqual({
      team: { id: { eq: TEAM } },
      state: { type: { nin: ["completed", "canceled"] }, name: { eqIgnoreCase: "In Review" } },
      project: { null: true },
      cycle: { null: true },
      projectMilestone: { id: { eq: "m-1" } },
      dueDate: { lt: "2026-12-31" },
    });
    expect(second.json!.variables.filter).toMatchObject({ project: { id: { eq: PROJECT } }, cycle: { id: { eq: "cy-1" } } });

    // Milestone "none" is the tickets in no milestone, not a milestone ID.
    const none = makeFetch(() => ({ data: { issues: { nodes: [] } } }));
    await adapterFor(none.impl, { teamId: TEAM }).listTickets({ milestoneId: "none" });
    expect(gqlCalls(none.calls)[0].json!.variables.filter).toMatchObject({ team: { id: { eq: TEAM } }, projectMilestone: { null: true } });

    // A project-scoped Phil project never lists another project's tickets.
    const scoped = makeFetch(() => ({ data: { issues: { nodes: [] } } }));
    expect(await adapterFor(scoped.impl).listTickets({ projectId: "none" })).toEqual([]);
    expect(scoped.calls).toHaveLength(0);
  });

  test("linear listPlanning for a project-scoped project lists only that project", async () => {
    const { calls, impl } = makeFetch(() => ({
      data: {
        project: { id: PROJECT, name: "Checkout", completedAt: null, canceledAt: null, projectMilestones: { nodes: [{ id: "m-1", name: "Beta" }] } },
        team: {
          cycles: {
            nodes: [
              { id: "cy-9", number: 9, name: null, startsAt: "2027-01-25T00:00:00Z", endsAt: "2027-02-08T00:00:00Z", isActive: false },
              { id: "cy-7", number: 7, name: "Sprint 7", startsAt: "2026-11-30T00:00:00Z", endsAt: "2026-12-14T00:00:00Z", isActive: true },
              { id: "cy-8", number: 8, name: null, startsAt: "2026-12-14T00:00:00Z", endsAt: "2026-12-28T00:00:00Z", isActive: false },
              { id: "cy-10", number: 10, name: null, startsAt: "2027-02-08T00:00:00Z", endsAt: "2027-02-22T00:00:00Z", isActive: false },
              { id: "cy-11", number: 11, name: null, startsAt: "2027-02-22T00:00:00Z", endsAt: "2027-03-08T00:00:00Z", isActive: false },
            ],
          },
          labels: { nodes: [{ name: "bug" }, { name: "phil" }] },
        },
      },
    }));
    const planning = await adapterFor(impl).listPlanning();
    expect(planning.projects).toEqual([{ id: PROJECT, name: "Checkout", milestones: [{ id: "m-1", name: "Beta" }] }]);
    expect(planning.cycles.map((c) => [c.number, c.name, c.current])).toEqual([
      [7, "Sprint 7", true],
      [8, "Cycle 8", false],
      [9, "Cycle 9", false],
      [10, "Cycle 10", false],
    ]);
    expect(planning.milestones).toEqual([]);
    expect(planning.labels).toEqual(["bug", "phil"]);
    const call = gqlCalls(calls)[0];
    expect(call.json!.variables).toMatchObject({ teamId: TEAM, projectId: PROJECT });
    expect(call.json!.query).not.toContain("projects(");
  });

  test("linear listPlanning for a team lists its open projects with their milestones", async () => {
    const project = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, completedAt: null, canceledAt: null, projectMilestones: { nodes: [] }, ...extra });
    const { calls, impl } = makeFetch(() => ({
      data: {
        team: {
          projects: { nodes: [project("p-open"), project("p-done", { completedAt: "2026-11-01T00:00:00Z" }), project("p-cancelled", { canceledAt: "2026-11-01T00:00:00Z" })] },
          cycles: { nodes: [] },
          labels: { nodes: [] },
        },
      },
    }));
    const planning = await adapterFor(impl, { teamId: TEAM }).listPlanning();
    expect(planning.projects).toEqual([{ id: "p-open", name: "p-open", milestones: [] }]);
    expect(planning.cycles).toEqual([]);
    expect(gqlCalls(calls)[0].json!.variables).toEqual({ teamId: TEAM, cycleFilter: { endsAt: { gt: expect.any(String) } } });
  });

  test("a ticket's author is the creator's name, then display name, then unknown", async () => {
    const { impl } = makeFetch(() => ({
      data: {
        searchIssues: {
          nodes: [issueNode(1), issueNode(2, { creator: { name: null, displayName: "ada" } }), issueNode(3, { creator: null })],
        },
      },
    }));
    const tickets = await adapterFor(impl).searchTickets("x", { limit: 5 });
    expect(tickets.map((t) => t.author)).toEqual(["Ada Lovelace", "ada", "unknown"]);
  });

  test("searchTickets with includeClosed drops the closed-state exclusion and keeps the scope", async () => {
    const { calls, impl } = makeFetch(() => ({ data: { searchIssues: { nodes: [issueNode(1, { state: { name: "Done", type: "completed" } })] } } }));
    const tickets = await adapterFor(impl).searchTickets("x", { limit: 5, includeClosed: true });
    expect(gqlCalls(calls)[0].json!.variables.filter).toEqual({ team: { id: { eq: TEAM } }, project: { id: { eq: PROJECT } } });
    expect(tickets.map((t) => [t.externalKey, t.state])).toEqual([["ENG-1", "closed"]]);
  });

  test("searchTickets with only a team omits the project filter", async () => {
    const { calls, impl } = makeFetch(() => ({ data: { searchIssues: { nodes: [] } } }));
    await adapterFor(impl, { teamId: TEAM }).searchTickets("x", { limit: 3 });
    expect(gqlCalls(calls)[0].json!.variables.filter).toEqual({ team: { id: { eq: TEAM } }, state: { type: { nin: ["completed", "canceled"] } } });
  });

  test("searchTickets and recentOpenTickets drop issues from other teams or projects", async () => {
    const nodes = [
      issueNode(1),
      issueNode(2, { team: { id: OTHER_TEAM } }),
      issueNode(3, { project: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" } }),
      issueNode(4, { project: null }),
    ];
    const { impl } = makeFetch((c) => (c.json!.query.includes("searchIssues") ? { data: { searchIssues: { nodes } } } : { data: { issues: { nodes } } }));
    const adapter = adapterFor(impl);
    expect((await adapter.searchTickets("x", { limit: 10 })).map((t) => t.externalKey)).toEqual(["ENG-1"]);
    expect((await adapter.recentOpenTickets(10)).map((t) => t.externalKey)).toEqual(["ENG-1"]);
  });

  test("recentOpenTickets queries issues ordered by update with the scope filter", async () => {
    const { calls, impl } = makeFetch(() => ({ data: { issues: { nodes: [issueNode(1)] } } }));
    await adapterFor(impl).recentOpenTickets(20);
    const call = gqlCalls(calls)[0];
    expect(call.json!.query).toContain("orderBy: updatedAt");
    expect(call.json!.variables.first).toBe(20);
    expect(call.json!.variables.filter.project).toEqual({ id: { eq: PROJECT } });
  });

  test("getTicket returns the issue with its comments, and rejects an out-of-scope issue", async () => {
    const withComments = issueNode(1, {
      state: { type: "completed" },
      comments: { nodes: [{ id: "c1", body: "first", createdAt: "2026-12-01T00:00:00Z", user: null, botActor: { id: "bot-1" } }] },
    });
    const { impl } = makeFetch(() => ({ data: { issue: withComments } }));
    const ticket = await adapterFor(impl).getTicket(ISSUE);
    expect(ticket.state).toBe("closed");
    // A bot actor's comment (an integration) is not one of the ticket's people.
    expect(ticket.comments).toEqual([
      { id: "c1", author: { id: "bot-1", isBot: true }, body: "first", createdAt: "2026-12-01T00:00:00Z", trusted: false },
    ]);

    const foreign = makeFetch(() => ({ data: { issue: issueNode(2, { team: { id: OTHER_TEAM } }) } }));
    await expect(adapterFor(foreign.impl).getTicket(ISSUE)).rejects.toThrow(/not found/);
  });

  test("a Linear comment is trusted only from a workspace user who is not a guest", async () => {
    const at = "2026-12-01T00:00:00Z";
    const withComments = issueNode(1, {
      comments: {
        nodes: [
          { id: "member", body: "m", createdAt: at, user: { id: "u1", guest: false }, botActor: null },
          { id: "guest", body: "g", createdAt: at, user: { id: "u2", guest: true }, botActor: null },
          { id: "integration", body: "i", createdAt: at, user: null, botActor: { id: "bot-1" } },
          // A comment synced from outside Linear (Slack, a support tool) has no user.
          { id: "synced", body: "s", createdAt: at, user: null, botActor: null, externalUser: { id: "ext-1" } },
        ],
      },
    });
    const { calls, impl } = makeFetch(() => ({ data: { issue: withComments } }));
    const ticket = await adapterFor(impl).getTicket(ISSUE);
    expect(Object.fromEntries(ticket.comments.map((c) => [c.id, c.trusted]))).toEqual({
      member: true,
      guest: false,
      integration: false,
      synced: false,
    });
    expect(gqlCalls(calls)[0].json!.query).toContain("user { id guest }");
  });

  test("createTicket sends issueCreate with the phil label, creating the label if it is missing", async () => {
    const { calls, impl } = makeFetch((c) => {
      const q = c.json!.query;
      if (q.includes("labels(filter")) return { data: { team: { labels: { nodes: [] } } } };
      if (q.includes("issueLabelCreate")) return { data: { issueLabelCreate: { success: true, issueLabel: { id: "label-new" } } } };
      if (q.includes("issueCreate")) return { data: { issueCreate: { success: true, issue: issueNode(5) } } };
      return undefined;
    });
    const ticket = await adapterFor(impl).createTicket({ title: "T", body: "B", labels: ["phil"] });
    const gql = gqlCalls(calls);
    expect(gql[1].json!.variables).toEqual({ input: { name: "phil", teamId: TEAM } });
    expect(gql[2].json!.query).toContain("issueCreate");
    expect(gql[2].json!.variables).toEqual({ input: { teamId: TEAM, projectId: PROJECT, title: "T", description: "B", labelIds: ["label-new"] } });
    expect(ticket.externalKey).toBe("ENG-5");
  });

  test("createTicket reuses an existing phil label", async () => {
    const { calls, impl } = makeFetch((c) => {
      const q = c.json!.query;
      if (q.includes("labels(filter")) return { data: { team: { labels: { nodes: [{ id: "label-old", name: "phil" }] } } } };
      if (q.includes("issueCreate")) return { data: { issueCreate: { success: true, issue: issueNode(5) } } };
      return undefined;
    });
    await adapterFor(impl, { teamId: TEAM }).createTicket({ title: "T", body: "B", labels: ["phil"] });
    const gql = gqlCalls(calls);
    expect(gql).toHaveLength(2);
    expect(gql[1].json!.variables.input).toEqual({ teamId: TEAM, title: "T", description: "B", labelIds: ["label-old"] });
  });

  test("addLabel and removeLabel use issueAddLabel and issueRemoveLabel", async () => {
    const { calls, impl } = makeFetch((c) => {
      const q = c.json!.query;
      if (q.includes(SCOPE_QUERY_MARK)) return IN_SCOPE;
      if (q.includes("labels(filter")) return { data: { team: { labels: { nodes: [{ id: "label-old", name: "phil" }] } } } };
      return { data: { ok: { success: true } } };
    });
    const adapter = adapterFor(impl);
    await adapter.addLabel(ISSUE, "phil");
    await adapter.removeLabel(ISSUE, "phil");
    const mutations = gqlCalls(calls).filter((c) => c.json!.query.startsWith("mutation"));
    expect(mutations[0].json!.query).toContain("issueAddLabel");
    expect(mutations[0].json!.variables).toEqual({ id: ISSUE, labelId: "label-old" });
    expect(mutations[1].json!.query).toContain("issueRemoveLabel");
  });

  test("removeLabel on a label that does not exist does nothing", async () => {
    const { calls, impl } = makeFetch((c) => (c.json!.query.includes(SCOPE_QUERY_MARK) ? IN_SCOPE : { data: { team: { labels: { nodes: [] } } } }));
    await expect(adapterFor(impl).removeLabel(ISSUE, "phil")).resolves.toBeUndefined();
    expect(gqlCalls(calls).filter((c) => c.json!.query.startsWith("mutation"))).toHaveLength(0);
  });

  test("writes to an out-of-scope issue throw and send no mutation", async () => {
    const wrongTeam = { data: { issue: { team: { id: OTHER_TEAM }, project: { id: PROJECT } } } };
    const wrongProject = { data: { issue: { team: { id: TEAM }, project: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" } } } };
    const notFound = { data: { issue: null } };
    for (const response of [wrongTeam, wrongProject, notFound]) {
      const { calls, impl } = makeFetch((c) => (c.json!.query.includes(SCOPE_QUERY_MARK) ? response : { data: { team: { labels: { nodes: [{ id: "l", name: "phil" }] } } } }));
      const adapter = adapterFor(impl);
      await expect(adapter.postComment(ISSUE, "x")).rejects.toThrow("issue out of scope");
      await expect(adapter.addLabel(ISSUE, "phil")).rejects.toThrow("issue out of scope");
      await expect(adapter.removeLabel(ISSUE, "phil")).rejects.toThrow("issue out of scope");
      expect(gqlCalls(calls).filter((c) => c.json!.query.startsWith("mutation"))).toHaveLength(0);
    }
  });

  describe("ticket changes", () => {
    const CYCLE = "66666666-6666-4666-8666-666666666666";
    const MILESTONE = "77777777-7777-4777-8777-777777777777";
    const OTHER_PROJECT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const LABELS: Record<string, string> = { bug: "label-bug", "needs info": "label-ni", "area/ui": "label-area-ui" };

    type Lookups = { issue?: unknown; cycleTeam?: string; projectTeams?: string[]; milestoneProject?: string; milestoneTeams?: string[] };
    // Answers each lookup the way Linear would for an in-scope ticket, unless a lookup is overridden.
    function changeFetch(over: Lookups = {}) {
      return makeFetch((c) => {
        const q = c.json!.query;
        const v = c.json!.variables;
        if (q.includes(SCOPE_QUERY_MARK)) return over.issue ?? IN_SCOPE;
        if (q.includes("cycle(id:")) return { data: { cycle: { id: v.id, team: { id: over.cycleTeam ?? TEAM } } } };
        if (q.includes("projectMilestone(id:")) {
          const teams = (over.milestoneTeams ?? [TEAM]).map((id) => ({ id }));
          return { data: { projectMilestone: { id: v.id, project: { id: over.milestoneProject ?? PROJECT, teams: { nodes: teams } } } } };
        }
        if (q.includes("project(id:")) return { data: { project: { id: v.id, teams: { nodes: (over.projectTeams ?? [TEAM]).map((id) => ({ id })) } } } };
        if (q.includes("labels(filter")) {
          const id = LABELS[String(v.name).toLowerCase()];
          return { data: { team: { labels: { nodes: id ? [{ id, name: v.name }] : [] } } } };
        }
        if (q.includes("issueUpdate")) return { data: { issueUpdate: { success: true, issue: issueNode(1, { priority: 1 }) } } };
        return undefined;
      });
    }
    const mutations = (calls: Call[]) => gqlCalls(calls).filter((c) => c.json!.query.startsWith("mutation"));

    test("linear updateTicket sends one issueUpdate with mapped input", async () => {
      const { calls, impl } = changeFetch();
      const ticket = await adapterFor(impl).updateTicket(ISSUE, {
        priority: 1,
        cycleId: CYCLE,
        milestoneId: MILESTONE,
        dueDate: "2026-12-20",
        addLabels: ["Bug"],
        removeLabels: ["needs info"],
      });
      const sent = mutations(calls);
      expect(sent).toHaveLength(1);
      expect(sent[0].json!.query).toContain("issueUpdate(id: $id, input: $input)");
      expect(sent[0].json!.variables).toEqual({
        id: ISSUE,
        input: { priority: 1, cycleId: CYCLE, projectMilestoneId: MILESTONE, dueDate: "2026-12-20", addedLabelIds: ["label-bug"], removedLabelIds: ["label-ni"] },
      });
      // The scope check runs before the write, and every id travels as a variable.
      const all = gqlCalls(calls);
      expect(all.findIndex((c) => c.json!.query.includes(SCOPE_QUERY_MARK))).toBeLessThan(all.indexOf(sent[0]));
      for (const call of all) for (const value of [ISSUE, CYCLE, MILESTONE, "2026-12-20"]) expect(call.json!.query).not.toContain(value);
      expect(ticket.externalKey).toBe("ENG-1");
      expect(ticket.planning.priority).toBe(1);
    });

    test("null clears a field, and validateChanges makes no writes", async () => {
      const { calls, impl } = changeFetch();
      const adapter = adapterFor(impl);
      await adapter.validateChanges(ISSUE, { priority: 2, cycleId: CYCLE, milestoneId: MILESTONE, dueDate: "2026-12-20", addLabels: ["bug"] });
      expect(mutations(calls)).toHaveLength(0);
      await adapter.updateTicket(ISSUE, { cycleId: null, milestoneId: null, dueDate: null });
      expect(mutations(calls)[0].json!.variables.input).toEqual({ cycleId: null, projectMilestoneId: null, dueDate: null });
    });

    test("refuses a cycle from another team", async () => {
      const { calls, impl } = changeFetch({ cycleTeam: OTHER_TEAM });
      const adapter = adapterFor(impl);
      for (const call of [() => adapter.validateChanges(ISSUE, { cycleId: CYCLE }), () => adapter.updateTicket(ISSUE, { cycleId: CYCLE })]) {
        const error = await call().catch((e: Error) => e);
        expect(error).toBeInstanceOf(ChangeRefusedError);
        expect((error as Error).message).toBe("Cycle isn't in this team.");
      }
      expect(mutations(calls)).toHaveLength(0);
      // An id that isn't a UUID, or one Linear can't find, is refused the same way.
      await expect(adapter.updateTicket(ISSUE, { cycleId: "ENG°12" })).rejects.toThrow("Cycle isn't in this team.");
      const missing = makeFetch((c) => (c.json!.query.includes(SCOPE_QUERY_MARK) ? IN_SCOPE : { errors: [{ message: "Entity not found: Cycle" }] }));
      await expect(adapterFor(missing.impl).updateTicket(ISSUE, { cycleId: CYCLE })).rejects.toThrow("Cycle isn't in this team.");
      expect(mutations(missing.calls)).toHaveLength(0);
    });

    test("refuses the phil label", async () => {
      const { calls, impl } = changeFetch();
      const adapter = adapterFor(impl);
      for (const changes of [{ addLabels: ["phil"] }, { removeLabels: ["PHIL"] }, { addLabels: ["bug", " Phil "] }]) {
        const error = await adapter.updateTicket(ISSUE, changes).catch((e: Error) => e);
        expect(error).toBeInstanceOf(ChangeRefusedError);
        expect((error as Error).message).toBe("The phil label is changed by picking up, not directly.");
      }
      expect(mutations(calls)).toHaveLength(0);
    });

    test("refuses an unknown label, and never creates one", async () => {
      const { calls, impl } = changeFetch();
      const adapter = adapterFor(impl);
      await expect(adapter.updateTicket(ISSUE, { addLabels: ["bug", "nope"] })).rejects.toThrow(new ChangeRefusedError("There's no label named nope."));
      await expect(adapter.updateTicket(ISSUE, { removeLabels: ["gone"] })).rejects.toThrow("There's no label named gone.");
      expect(mutations(calls)).toHaveLength(0);
      for (const call of gqlCalls(calls)) expect(call.json!.query).not.toContain("issueLabelCreate");
    });

    test("refuses empty or path-like label names before any request", async () => {
      const { calls, impl } = changeFetch();
      for (const [name, shown] of [["..", ".."], [".", "."], [" ", ""]]) {
        await expect(adapterFor(impl).updateTicket(ISSUE, { addLabels: [name] })).rejects.toThrow(new ChangeRefusedError(`There's no label named ${shown}.`));
      }
      expect(calls).toHaveLength(0);
    });

    test("a label name with a slash is looked up like any other", async () => {
      const { calls, impl } = changeFetch();
      await adapterFor(impl).updateTicket(ISSUE, { addLabels: ["area/ui"] });
      expect(mutations(calls)[0].json!.variables.input).toEqual({ addedLabelIds: ["label-area-ui"] });
    });

    test("project-scoped project can't change projectId", async () => {
      const { calls, impl } = changeFetch();
      const adapter = adapterFor(impl);
      for (const projectId of [OTHER_PROJECT, null, PROJECT]) {
        await expect(adapter.updateTicket(ISSUE, { projectId })).rejects.toThrow(new ChangeRefusedError("This project can't move tickets to another project."));
      }
      expect(mutations(calls)).toHaveLength(0);
    });

    test("a team-scoped project moves tickets only between the team's projects", async () => {
      const teamIssue = { data: { issue: { team: { id: TEAM }, project: null } } };
      const ok = changeFetch({ issue: teamIssue });
      await adapterFor(ok.impl, { teamId: TEAM }).updateTicket(ISSUE, { projectId: OTHER_PROJECT });
      expect(mutations(ok.calls)[0].json!.variables.input).toEqual({ projectId: OTHER_PROJECT });
      const project = gqlCalls(ok.calls).find((c) => c.json!.query.includes("project(id:"))!;
      expect(project.json!.variables).toEqual({ id: OTHER_PROJECT, teamId: TEAM });

      const foreign = changeFetch({ issue: teamIssue, projectTeams: [OTHER_TEAM] });
      await expect(adapterFor(foreign.impl, { teamId: TEAM }).updateTicket(ISSUE, { projectId: OTHER_PROJECT })).rejects.toThrow(
        new ChangeRefusedError("Project isn't in this team."),
      );
      expect(mutations(foreign.calls)).toHaveLength(0);
    });

    test("a milestone must be in the team and in the ticket's resulting project", async () => {
      const otherProject = changeFetch({ milestoneProject: OTHER_PROJECT });
      await expect(adapterFor(otherProject.impl).updateTicket(ISSUE, { milestoneId: MILESTONE })).rejects.toThrow(
        new ChangeRefusedError("That milestone belongs to another project."),
      );
      const otherTeam = changeFetch({ milestoneTeams: [OTHER_TEAM] });
      await expect(adapterFor(otherTeam.impl).updateTicket(ISSUE, { milestoneId: MILESTONE })).rejects.toThrow(new ChangeRefusedError("Milestone isn't in this team."));

      // Team-scoped: the resulting project is the one the change names, and no project means no milestone.
      const teamIssue = { data: { issue: { team: { id: TEAM }, project: { id: PROJECT } } } };
      const moving = changeFetch({ issue: teamIssue, milestoneProject: OTHER_PROJECT });
      await adapterFor(moving.impl, { teamId: TEAM }).updateTicket(ISSUE, { projectId: OTHER_PROJECT, milestoneId: MILESTONE });
      expect(mutations(moving.calls)[0].json!.variables.input).toEqual({ projectId: OTHER_PROJECT, projectMilestoneId: MILESTONE });
      const leaving = changeFetch({ issue: teamIssue });
      await expect(adapterFor(leaving.impl, { teamId: TEAM }).updateTicket(ISSUE, { projectId: null, milestoneId: MILESTONE })).rejects.toThrow(
        "That milestone belongs to another project.",
      );
      for (const f of [otherProject, otherTeam, leaving]) expect(mutations(f.calls)).toHaveLength(0);
    });

    test("refuses a ticket out of scope", async () => {
      const wrongTeam = { data: { issue: { team: { id: OTHER_TEAM }, project: { id: PROJECT } } } };
      const wrongProject = { data: { issue: { team: { id: TEAM }, project: { id: OTHER_PROJECT } } } };
      const notFound = { errors: [{ message: "Entity not found: Issue" }] };
      for (const issue of [wrongTeam, wrongProject, notFound]) {
        const { calls, impl } = changeFetch({ issue });
        await expect(adapterFor(impl).updateTicket(ISSUE, { priority: 2 })).rejects.toThrow(new ChangeRefusedError("That ticket isn't in this project."));
        expect(mutations(calls)).toHaveLength(0);
      }
    });

    test("refuses a bad due date or priority before any request", async () => {
      const { calls, impl } = changeFetch();
      const adapter = adapterFor(impl);
      for (const dueDate of ["2026-13-01", "12/20/2026", "2026-02-30", "2026-12-20T00:00:00Z", ""]) {
        await expect(adapter.updateTicket(ISSUE, { dueDate })).rejects.toThrow(new ChangeRefusedError("Due date must be YYYY-MM-DD."));
      }
      await expect(adapter.updateTicket(ISSUE, { priority: 7 as never })).rejects.toThrow(ChangeRefusedError);
      expect(calls).toHaveLength(0);
    });
  });

  test("the scope check passes ids as variables", async () => {
    const { calls, impl } = makeFetch((c) => (c.json!.query.includes(SCOPE_QUERY_MARK) ? IN_SCOPE : { data: { commentCreate: { comment: { id: "c" } } } }));
    await adapterFor(impl).postComment(ISSUE, "x");
    const check = gqlCalls(calls)[0];
    expect(check.json!.query).not.toContain(ISSUE);
    expect(check.json!.variables).toEqual({ id: ISSUE });
  });

  test("a non-UUID externalId throws before any fetch", async () => {
    const { calls, impl } = makeFetch();
    const adapter = adapterFor(impl);
    for (const bad of ["", "ENG-123", `${ISSUE}"`, "1/../../x", `${ISSUE}\n`]) {
      await expect(adapter.getTicket(bad)).rejects.toThrow("invalid issue id");
      await expect(adapter.postComment(bad, "x")).rejects.toThrow("invalid issue id");
      await expect(adapter.addLabel(bad, "l")).rejects.toThrow("invalid issue id");
      await expect(adapter.removeLabel(bad, "l")).rejects.toThrow("invalid issue id");
    }
    expect(calls).toHaveLength(0);
  });

  test("a non-UUID team or project throws at construction", () => {
    expect(() => linearAdapter(fakeEnv(), "t", { teamId: "ENG" })).toThrow("invalid team id");
    expect(() => linearAdapter(fakeEnv(), "t", { teamId: TEAM, projectId: "x" })).toThrow("invalid project id");
  });

  test("HTTP and GraphQL errors throw without echoing the response body or token", async () => {
    const http = makeFetch(() => new Response("lin_oauth_fake secret body", { status: 401 }));
    const httpError = await adapterFor(http.impl).postComment(ISSUE, "x").catch((e: Error) => e);
    expect((httpError as Error).message).toMatch(/401/);
    expect((httpError as Error).message).not.toContain("lin_oauth_fake");

    const graphql = makeFetch(() => ({ errors: [{ message: "internal detail" }] }));
    const gqlError = await adapterFor(graphql.impl).postComment(ISSUE, "x").catch((e: Error) => e);
    expect((gqlError as Error).message).toMatch(/graphql error/);
    expect((gqlError as Error).message).not.toContain("internal detail");
  });
});

describe("linearAdapter statuses and sync comments", () => {
  const adapterFor = (impl: typeof fetch) => linearAdapter(fakeEnv(), "lin_oauth_fake", { teamId: TEAM, projectId: PROJECT }, impl);
  const STATES_QUERY_MARK = "states {";
  const states = [
    { id: "s-done", name: "Done", type: "completed", position: 2 },
    { id: "s-dup", name: "Duplicate", type: "duplicate", position: 3 },
    { id: "s-prog", name: "In Progress", type: "started", position: 1 },
    { id: "s-back", name: "Backlog", type: "backlog", position: 0 },
  ];
  const STATES = { data: { team: { states: { nodes: states } } } };

  test("listStatuses orders the team's states by position, and a duplicate state counts as canceled", async () => {
    const { calls, impl } = makeFetch(() => STATES);
    const result = await adapterFor(impl).listStatuses();
    expect(result).toEqual([
      { id: "s-back", name: "Backlog", type: "backlog" },
      { id: "s-prog", name: "In Progress", type: "started" },
      { id: "s-done", name: "Done", type: "completed" },
      { id: "s-dup", name: "Duplicate", type: "canceled" },
    ]);
    const call = gqlCalls(calls)[0];
    expect(call.json!.query).toContain("team(id: $teamId)");
    expect(call.json!.variables).toEqual({ teamId: TEAM });
  });

  test("getStatus reads the issue's state; a missing or out-of-scope issue is a 404 TicketApiError that is not retryable", async () => {
    const state = { id: "s-prog", name: "In Progress", type: "started" };
    const found = makeFetch(() => ({ data: { issue: { state, team: { id: TEAM }, project: { id: PROJECT } } } }));
    expect(await adapterFor(found.impl).getStatus(ISSUE)).toEqual(state);
    expect(gqlCalls(found.calls)[0].json!.variables).toEqual({ id: ISSUE });

    for (const response of [
      { data: null, errors: [{ message: "Entity not found: Issue" }] },
      { data: { issue: { state, team: { id: OTHER_TEAM }, project: { id: PROJECT } } } },
      { data: { issue: { state, team: { id: TEAM }, project: { id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" } } } },
    ]) {
      const { impl } = makeFetch(() => response);
      const error = await adapterFor(impl).getStatus(ISSUE).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TicketApiError);
      expect(error).toMatchObject({ status: 404, retryable: false });
    }
  });

  test("setStatus refuses a state that isn't the team's and sends issueUpdate with stateId otherwise", async () => {
    const { calls, impl } = makeFetch((c) => {
      if (c.json!.query.includes(STATES_QUERY_MARK)) return STATES;
      if (c.json!.query.includes(SCOPE_QUERY_MARK)) return IN_SCOPE;
      return { data: { issueUpdate: { success: true } } };
    });
    const adapter = adapterFor(impl);
    await expect(adapter.setStatus(ISSUE, "someone-elses-state")).rejects.toBeInstanceOf(ChangeRefusedError);
    expect(gqlCalls(calls).some((c) => c.json!.query.startsWith("mutation"))).toBe(false);

    await adapter.setStatus(ISSUE, "s-prog");
    const mutation = gqlCalls(calls).find((c) => c.json!.query.startsWith("mutation"))!;
    expect(mutation.json!.query).toContain("issueUpdate");
    expect(mutation.json!.variables).toEqual({ id: ISSUE, input: { stateId: "s-prog" } });
  });

  test("setStatus on an issue out of scope writes nothing", async () => {
    const { calls, impl } = makeFetch((c) =>
      c.json!.query.includes(STATES_QUERY_MARK) ? STATES : { data: { issue: { team: { id: OTHER_TEAM }, project: { id: PROJECT } } } },
    );
    await expect(adapterFor(impl).setStatus(ISSUE, "s-prog")).rejects.toThrow("issue out of scope");
    expect(gqlCalls(calls).some((c) => c.json!.query.startsWith("mutation"))).toBe(false);
  });

  test("out-of-scope writes and a malformed id fail with errors that are not retryable", async () => {
    const outOfScope = makeFetch((c) =>
      c.json!.query.includes(STATES_QUERY_MARK) ? STATES : { data: { issue: { team: { id: OTHER_TEAM }, project: { id: PROJECT } } } },
    );
    const adapter = adapterFor(outOfScope.impl);
    const writes = [
      () => adapter.setStatus(ISSUE, "s-prog"),
      () => adapter.postComment(ISSUE, "x"),
      () => adapter.addLabel(ISSUE, "phil-pr"),
      () => adapter.removeLabel(ISSUE, "phil-pr"),
    ];
    for (const write of writes) {
      const error = await write().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TicketApiError);
      expect((error as Error).message).toBe("issue out of scope");
      expect(isRetryable(error)).toBe(false);
    }
    const malformed = await adapter.postComment("not-a-uuid", "x").catch((e: unknown) => e);
    expect((malformed as Error).message).toBe("invalid issue id");
    expect(isRetryable(malformed)).toBe(false);
  });

  test("an issueUpdate that reports success: false is a non-retryable TicketApiError", async () => {
    const { impl } = makeFetch((c) => {
      if (c.json!.query.includes(STATES_QUERY_MARK)) return STATES;
      if (c.json!.query.includes(SCOPE_QUERY_MARK)) return IN_SCOPE;
      return { data: { issueUpdate: { success: false } } };
    });
    const error = await adapterFor(impl).setStatus(ISSUE, "s-prog").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TicketApiError);
    expect(isRetryable(error)).toBe(false);
  });

  test("commentIdFor is a stable version 4 UUID that differs by key", async () => {
    const a = await commentIdFor("item-1:started");
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await commentIdFor("item-1:started")).toBe(a);
    expect(await commentIdFor("item-1:merged")).not.toBe(a);
  });

  test("postComment with a key sends a stable UUID-shaped id; hasComment finds it and returns null when Linear says not found", async () => {
    const id = await commentIdFor("item-1:started");
    const posted = makeFetch((c) =>
      c.json!.query.includes(SCOPE_QUERY_MARK) ? IN_SCOPE : { data: { commentCreate: { success: true, comment: { id } } } },
    );
    expect(await adapterFor(posted.impl).postComment(ISSUE, "Started building.", { key: "item-1:started" })).toEqual({ id });
    const mutation = gqlCalls(posted.calls).find((c) => c.json!.query.startsWith("mutation"))!;
    expect(mutation.json!.variables).toEqual({ input: { issueId: ISSUE, body: "Started building.", id } });

    const plain = makeFetch((c) => (c.json!.query.includes(SCOPE_QUERY_MARK) ? IN_SCOPE : { data: { commentCreate: { success: true, comment: { id: "c-2" } } } }));
    await adapterFor(plain.impl).postComment(ISSUE, "no key");
    expect(gqlCalls(plain.calls).find((c) => c.json!.query.startsWith("mutation"))!.json!.variables).toEqual({ input: { issueId: ISSUE, body: "no key" } });

    const found = makeFetch(() => ({ data: { comment: { id, issue: { id: ISSUE } } } }));
    expect(await adapterFor(found.impl).hasComment(ISSUE, "item-1:started", 0)).toEqual({ id });
    expect(gqlCalls(found.calls)[0].json!.variables).toEqual({ id });

    const missing = makeFetch(() => ({ data: null, errors: [{ message: "Entity not found: Comment" }] }));
    expect(await adapterFor(missing.impl).hasComment(ISSUE, "item-1:started", 0)).toBeNull();

    const elsewhere = makeFetch(() => ({ data: { comment: { id, issue: { id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" } } } }));
    expect(await adapterFor(elsewhere.impl).hasComment(ISSUE, "item-1:started", 0)).toBeNull();

    const broken = makeFetch(() => ({ errors: [{ message: "Internal error" }] }));
    await expect(adapterFor(broken.impl).hasComment(ISSUE, "item-1:started", 0)).rejects.toThrow("graphql error");
  });

  test("a 429 or RATELIMITED GraphQL error is retryable; another GraphQL error is not", async () => {
    const tooMany = makeFetch(() => new Response("{}", { status: 429 }));
    const e429 = await adapterFor(tooMany.impl).listStatuses().catch((e: unknown) => e);
    expect(e429).toBeInstanceOf(TicketApiError);
    expect((e429 as Error).message).toBe("Linear list statuses failed: 429");
    expect(isRetryable(e429)).toBe(true);

    // Linear reports its rate limit as HTTP 400 with an error code, or as a 200 with errors.
    const limited400 = makeFetch(() => new Response(JSON.stringify({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }), { status: 400 }));
    expect(isRetryable(await adapterFor(limited400.impl).listStatuses().catch((e: unknown) => e))).toBe(true);
    const limited200 = makeFetch(() => ({ errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] }));
    const e200 = await adapterFor(limited200.impl).listStatuses().catch((e: unknown) => e);
    expect(e200).toBeInstanceOf(TicketApiError);
    expect((e200 as Error).message).toBe("Linear list statuses failed: graphql error");
    expect(isRetryable(e200)).toBe(true);

    const other = makeFetch(() => ({ errors: [{ message: "Argument invalid", extensions: { code: "INVALID_INPUT" } }] }));
    const eOther = await adapterFor(other.impl).listStatuses().catch((e: unknown) => e);
    expect(eOther).toBeInstanceOf(TicketApiError);
    expect(isRetryable(eOther)).toBe(false);

    const bad400 = makeFetch(() => new Response("{}", { status: 400 }));
    expect(isRetryable(await adapterFor(bad400.impl).listStatuses().catch((e: unknown) => e))).toBe(false);
    const down = makeFetch(() => new Response("", { status: 503 }));
    expect(isRetryable(await adapterFor(down.impl).listStatuses().catch((e: unknown) => e))).toBe(true);
  });
});

describe("isRetryable", () => {
  test("a network error is retryable; a refused or unsupported change is not", () => {
    expect(isRetryable(new TypeError("fetch failed"))).toBe(true);
    expect(isRetryable(new ChangeRefusedError("no"))).toBe(false);
    expect(isRetryable(new TicketApiError("x", 408, true))).toBe(true);
  });
});

describe("linearActorTrusted", () => {
  beforeEach(() => clearLinearActorCache());
  const PERSON = "55555555-5555-4555-8555-555555555555";
  const person = { id: PERSON, isBot: false };
  const answer = (user: Record<string, unknown> | null) => makeFetch(() => ({ data: { user: user && { id: PERSON, ...user } } }));

  test("only a non-guest, active, non-app user is trusted; the ID travels as a variable", async () => {
    const member = answer({ guest: false, active: true, app: false });
    expect(await linearActorTrusted("t", person, member.impl)).toBe(true);
    expect(member.calls[0].json?.query).toContain("user(id: $id) { id guest active app }");
    expect(member.calls[0].json?.variables).toEqual({ id: PERSON });
    for (const user of [{ guest: true, active: true, app: false }, { guest: false, active: false, app: false }, { guest: false, active: true, app: true }, null]) {
      clearLinearActorCache();
      expect(await linearActorTrusted("t", person, answer(user).impl)).toBe(false);
    }
  });

  test("a bot actor or one without a user ID is untrusted with no lookup", async () => {
    const { calls, impl } = answer({ guest: false, active: true, app: false });
    expect(await linearActorTrusted("t", { id: PERSON, isBot: true }, impl)).toBe(false);
    expect(await linearActorTrusted("t", { id: "", isBot: false }, impl)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("a failed lookup is untrusted and not cached", async () => {
    const failing = makeFetch(() => new Response("nope", { status: 500 }));
    expect(await linearActorTrusted("t", person, failing.impl)).toBe(false);
    const thrown = (async () => {
      throw new Error("network down");
    }) as typeof fetch;
    expect(await linearActorTrusted("t", person, thrown)).toBe(false);
    const member = answer({ guest: false, active: true, app: false });
    expect(await linearActorTrusted("t", person, member.impl)).toBe(true);
    expect(member.calls).toHaveLength(1);
  });
});

describe("linearIssueRef", () => {
  const ROUTING = { team: { id: TEAM }, project: { id: PROJECT }, identifier: "ENG-123", url: "https://linear.app/acme/issue/ENG-123", title: "Crash" };

  test("reads the issue's team, project and display fields with the id as a variable", async () => {
    const { calls, impl } = makeFetch(() => ({ data: { issue: ROUTING } }));
    expect(await linearIssueRef(fakeEnv(), "lin_oauth_fake", ISSUE, impl)).toEqual({
      teamId: TEAM,
      projectId: PROJECT,
      identifier: "ENG-123",
      url: "https://linear.app/acme/issue/ENG-123",
      title: "Crash",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url.href).toBe("https://api.linear.app/graphql");
    expect(calls[0].headers.get("Authorization")).toBe("Bearer lin_oauth_fake");
    expect(calls[0].json?.variables).toEqual({ id: ISSUE });
    expect(calls[0].json?.query).toContain("issue(id: $id) { team { id } project { id } identifier url title }");
    expect(calls[0].json?.query).not.toContain(ISSUE);
    // Read-only: no mutation.
    expect(calls[0].json?.query).not.toMatch(/mutation/);
  });

  test("an issue outside any project has no projectId", async () => {
    const { impl } = makeFetch(() => ({ data: { issue: { ...ROUTING, project: null } } }));
    const ref = await linearIssueRef(fakeEnv(), "t", ISSUE, impl);
    expect(ref).toEqual({ teamId: TEAM, identifier: "ENG-123", url: "https://linear.app/acme/issue/ENG-123", title: "Crash" });
  });

  test("an issue Linear can't find is null", async () => {
    const missing = makeFetch(() => ({ data: { issue: null } }));
    expect(await linearIssueRef(fakeEnv(), "t", ISSUE, missing.impl)).toBeNull();
    const entityNotFound = makeFetch(() => ({ data: null, errors: [{ message: "Entity not found: Issue", extensions: { code: "INVALID_INPUT" } }] }));
    expect(await linearIssueRef(fakeEnv(), "t", ISSUE, entityNotFound.impl)).toBeNull();
  });

  test("other failures throw without echoing the response", async () => {
    const http = makeFetch(() => new Response("secret body", { status: 500 }));
    const error = await linearIssueRef(fakeEnv(), "t", ISSUE, http.impl).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/500/);
    expect((error as Error).message).not.toContain("secret body");
    const gql = makeFetch(() => ({ errors: [{ message: "rate limited detail" }] }));
    const gqlError = await linearIssueRef(fakeEnv(), "t", ISSUE, gql.impl).catch((e: Error) => e);
    expect((gqlError as Error).message).toMatch(/graphql error/);
    expect((gqlError as Error).message).not.toContain("rate limited detail");
  });

  test("a non-UUID issue id throws before any fetch", async () => {
    const { calls, impl } = makeFetch();
    for (const bad of ["", "ENG-123", `${ISSUE}"`, `${ISSUE}\n`]) {
      await expect(linearIssueRef(fakeEnv(), "t", bad, impl)).rejects.toThrow("invalid issue id");
    }
    expect(calls).toHaveLength(0);
  });
});
