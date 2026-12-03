// The factory API, as the Worker serves it (see factory/worker/src/api.ts). Every call is a
// same-origin relative URL; the browser adds the Access cookie, Origin and Sec-Fetch-Site itself.

export type SourceKind = "github" | "linear";
export type Step = "converse" | "readiness" | "triage" | "classify_mention" | "match_ticket" | "plan" | "build" | "review" | "review_strong";
export const STEPS: Step[] = ["converse", "readiness", "triage", "classify_mention", "match_ticket", "plan", "build", "review", "review_strong"];

export type Registry = "npm" | "pypi" | "crates" | "go" | "rubygems";
export type ProjectSettings = {
  models?: Partial<Record<Step, string>>;
  trace?: boolean;
  logPayloads?: boolean;
  actionMode?: "cautious" | "trusted";
  buildBudgetUsd?: number;
  registries?: Registry[];
};
export type Project = {
  id: string;
  name: string;
  sourceKind: SourceKind;
  sourceRef: string;
  sourceParentRef?: string;
  repo: string;
  status: "active" | "paused";
  specMd: string;
  contextMd: string;
  policyMd: string;
  settings: ProjectSettings;
};
export type ProjectInput = Omit<Project, "id" | "sourceParentRef"> & { sourceParentRef?: string | null };

export type ItemState = "triaging" | "checking" | "waiting" | "ready" | "dropped" | "building" | "pr_open" | "failed" | "stopped";
/** Why an item is stuck with nothing scheduled (worker/src/db/repo.ts, NeedsAttention). */
export type NeedsAttention = "check_failed" | "parked" | null;
export type Item = {
  id: string;
  projectId: string;
  sourceKind: SourceKind;
  externalId: string;
  externalKey: string;
  externalUrl: string;
  title: string;
  state: ItemState;
  path: "quick" | "full" | "high_risk" | null;
  pathReasons: string[];
  openQuestions: string[];
  threadId: string;
  costUsd: number;
  pendingSince: number | null;
  buildQueuedAt: number | null;
  updatedAt: number;
  createdAt: number;
  needsAttention: NeedsAttention;
};
export type RunStatus = "queued" | "running" | "needs_you" | "held" | "stopped" | "failed" | "pr_open";
export type RunStage = "setup" | "plan" | "build" | "review" | "pr";
export type Run = {
  id: string;
  itemId: string;
  projectId: string;
  attempt: number;
  status: RunStatus;
  stage: RunStage;
  round: number;
  branch: string | null;
  prNumber: number | null;
  prUrl: string | null;
  draft: boolean;
  budgetUsd: number;
  spentUsd: number;
  question: string | null;
  questionKind: "ask" | "budget" | null;
  nudges: string[];
  startedAt: number | null;
  endedAt: number | null;
  lastActivityAt: number | null;
  stageTimes: Partial<Record<RunStage, { start: number; end?: number }>>;
  outcome: string | null;
  branchPushed: boolean;
};
export type RunEvent = { id: number; runId: string; itemId: string; at: number; kind: string; text: string };
export type ItemEvent = { id: string; itemId: string | null; at: number; kind: string; detail: Record<string, unknown> };
export type ModelCall = {
  id: string;
  itemId: string | null;
  chatId: string | null;
  step: Step;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  gatewayLogId: string | null;
  at: number;
};
export type Chat = { id: string; projectId: string; title: string; itemId: string | null; state: string; createdAt: number };

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  if (response.status === 401) {
    // The Access session ended: a reload sends the person to sign in again.
    try {
      window.location.reload();
    } catch {
      // not a real browser
    }
  }
  const data = (await response.json().catch(() => null)) as { error?: string } | null;
  if (!response.ok) throw new ApiError(response.status, data?.error ?? `request failed (${response.status})`);
  return data as T;
}

export const api = {
  listProjects: async () => (await request<{ projects: Project[] }>("GET", "/api/projects")).projects,
  createProject: async (input: ProjectInput) => (await request<{ project: Project }>("POST", "/api/projects", input)).project,
  updateProject: async (id: string, patch: Partial<ProjectInput>) =>
    (await request<{ project: Project }>("PATCH", `/api/projects/${encodeURIComponent(id)}`, patch)).project,
  listItems: async (projectId: string) =>
    (await request<{ items: Item[] }>("GET", `/api/projects/${encodeURIComponent(projectId)}/items`)).items,
  getItem: (id: string) =>
    request<{ item: Item; events: ItemEvent[]; modelCalls: ModelCall[] }>("GET", `/api/items/${encodeURIComponent(id)}`),
  createChat: async (projectId: string) =>
    (await request<{ chat: Chat }>("POST", `/api/projects/${encodeURIComponent(projectId)}/chats`)).chat,
};

export function chatSocketUrl(projectId: string): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}/api/projects/${encodeURIComponent(projectId)}/chat`;
}
