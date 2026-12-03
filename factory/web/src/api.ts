// The factory API, as the Worker serves it (see factory/worker/src/api.ts). Every call is a
// same-origin relative URL; the browser adds the Access cookie, Origin and Sec-Fetch-Site itself.

export type SourceKind = "github" | "linear";
export type Step = "converse" | "readiness" | "triage" | "classify_mention" | "match_ticket";
export const STEPS: Step[] = ["converse", "readiness", "triage", "classify_mention", "match_ticket"];

export type ProjectSettings = { models?: Partial<Record<Step, string>>; trace?: boolean; logPayloads?: boolean; actionMode?: "cautious" | "trusted" };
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

export type ItemState = "triaging" | "checking" | "waiting" | "ready" | "dropped";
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
  updatedAt: number;
  needsAttention: NeedsAttention;
};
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
