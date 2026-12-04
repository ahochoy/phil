// POST /webhooks/github and /webhooks/linear. No Access token (GitHub and Linear can't carry one), but
// every delivery must be signed: a bad or missing signature is 401 with nothing said about why.
//
// A signed event is routed to the project covering its source and handed to that project's ProjectAgent
// with waitUntil, so the response (202) never waits for triage: the agent's serial chain may be busy
// with a long pass. The agent records the delivery ID itself (dedup), so this route doesn't.
//   signed, no delivery ID  → 400 (GitHub; Linear's parser treats it as a bad signature)
//   ignored by the parser   → 202, nothing logged
//   no project covers it    → 202, an item-less `unrouted` event
//   routed                  → 202, the agent handles it
import { errorResponse, json } from "./api";
import { appendEvent, findProjectBySource, findRunsByPr } from "./db/repo";
import { d1Sql } from "./db/sql";
import type { Env } from "./env";
import { parseGithubWebhook } from "./tickets/github";
import { linearAccessToken, linearActorTrusted, linearIssueRef, parseLinearWebhook } from "./tickets/linear";
import { BadSignatureError, MissingDeliveryError, type PrEvent, type TicketEvent } from "./tickets/types";

const accepted = () => json(202, { ok: true });
const unauthorized = () => errorResponse(401, "unauthorized");

async function parse(source: "github" | "linear", request: Request, env: Env): Promise<TicketEvent | PrEvent | null> {
  if (source === "github") {
    const secret = await env.GITHUB_WEBHOOK_SECRET.get();
    // An empty secret would accept anything signed with an empty key; the slug drives the loop guard.
    if (!secret || !env.GITHUB_APP_SLUG) throw new Error("GitHub webhooks are not configured");
    return parseGithubWebhook(request, secret, env.GITHUB_APP_SLUG);
  }
  const secret = await env.LINEAR_WEBHOOK_SECRET.get();
  if (!secret) throw new Error("Linear webhooks are not configured");
  // A Comment webhook carries only the issue ID; the unscoped, read-only lookup finds its team and
  // project for routing. Writes stay in the project's scoped adapter.
  const resolveIssue = async (issueId: string) => linearIssueRef(env, await linearAccessToken(env), issueId);
  const handles = env.LINEAR_APP_HANDLE ? [env.LINEAR_APP_HANDLE] : [];
  const event = await parseLinearWebhook(request, secret, env.LINEAR_APP_USER_ID, resolveIssue, handles);
  // The parser leaves the actor untrusted; a non-guest person in the workspace is trusted after a lookup.
  // Phil's own events skip it (the loop guard drops them first). A failed token request is untrusted too.
  if (!event || event.actor.isPhil) return event;
  // Only Linear's own events reach here, and those are always TicketEvents.
  const trusted = await linearAccessToken(env).then(
    (token) => linearActorTrusted(token, event.actor),
    () => false,
  );
  return { ...event, actor: { ...event.actor, trusted } };
}

export async function handleWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const source = new URL(request.url).pathname.slice("/webhooks/".length);
  if (source !== "github" && source !== "linear") return errorResponse(404, "not found");
  if (request.method !== "POST") return errorResponse(405, "method not allowed");

  let event: TicketEvent | PrEvent | null;
  try {
    event = await parse(source, request, env);
  } catch (err) {
    if (err instanceof BadSignatureError) return unauthorized();
    // Signed, but without the delivery ID that dedup needs.
    if (err instanceof MissingDeliveryError) return errorResponse(400, "missing delivery id");
    // Signed, but not JSON: the sender's mistake, not worth a retry.
    if (err instanceof SyntaxError) return errorResponse(400, "invalid payload");
    throw err;
  }
  if (!event) return accepted();

  const db = d1Sql(env.DB);
  if (event.kind === "pr_closed") {
    const pr = event;
    // The runs that opened this PR say which projects it belongs to: a repo can have several projects
    // (GitHub or Linear sourced). Each project's agent dedups on <delivery>:<project>, so none is recorded here.
    const projectIds = [...new Set((await findRunsByPr(db, pr.repo, pr.prNumber)).map((run) => run.projectId))];
    for (const projectId of projectIds) {
      ctx.waitUntil(
        env.PROJECT_AGENT.getByName(projectId)
          .handlePrEvent(projectId, pr)
          .catch((err: unknown) => {
            console.error("webhook handling failed", { project: projectId, kind: pr.kind, error: err instanceof Error ? err.message : "unknown" });
          }),
      );
    }
    return accepted();
  }

  const project = await findProjectBySource(db, event.source.kind, event.source.ref, event.source.parentRef);
  if (!project) {
    await appendEvent(db, null, "unrouted", { source: event.source });
    return accepted();
  }
  const handled = env.PROJECT_AGENT.getByName(project.id)
    .handleEvent(project.id, event)
    .catch((err: unknown) => {
      console.error("webhook handling failed", { project: project.id, kind: event.kind, error: err instanceof Error ? err.message : "unknown" });
    });
  ctx.waitUntil(handled);
  return accepted();
}
