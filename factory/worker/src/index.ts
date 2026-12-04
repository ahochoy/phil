import { sameOriginAllowed, verifyAccess } from "./access";
import { errorResponse, handleApi } from "./api";
import type { Env } from "./env";
import { handleWebhook } from "./webhooks";

export { Ledger } from "./budget/ledger";
export { ProjectAgent } from "./project-agent";
export { RunAgent } from "./run/run-agent";
export { CodeSandbox } from "./run/sandbox";
export { SandboxOutbound } from "./run/sandbox-outbound";

// /api/* (Access-checked, the chat WebSocket included), /webhooks/* (signature-checked). Everything
// else is the web app, which wrangler.jsonc's assets binding serves before the Worker runs
// (run_worker_first lists only /api/* and /webhooks/*), so the 404 below is a backstop.
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    try {
      if (path === "/api" || path.startsWith("/api/")) {
        if (!(await verifyAccess(request, env))) return errorResponse(401, "unauthorized");
        // One guard for every write and the chat upgrade, before any route runs.
        if (!sameOriginAllowed(request)) return errorResponse(403, "cross-origin request refused");
        return await handleApi(request, env);
      }
      if (path.startsWith("/webhooks/")) return await handleWebhook(request, env, ctx);
      return errorResponse(404, "not found");
    } catch (err) {
      // For Phil's developers: the message only, never the request or a stack. The caller sees a generic error.
      console.error("request failed", { path, error: err instanceof Error ? err.message : "unknown" });
      return errorResponse(500, "internal error");
    }
  },
} satisfies ExportedHandler<Env>;
