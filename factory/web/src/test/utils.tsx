import { MantineProvider } from "@mantine/core";
import { render } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import type { ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { vi } from "vitest";
import { theme } from "../theme";
import type { Item, ModelCall, Project, Run, RunEvent, RunSummary, SpendResponse } from "../api";

// Every test renders Mantine with env="test": no transitions (which run on real timers and slow a loaded
// run down) and no floating "reference hidden" check (jsdom's elements have no size, so Mantine would hide
// every popover). Test files with their own provider pass the same prop.
export function renderRoute(element: ReactElement, path: string, url = path) {
  return render(
    <MantineProvider theme={theme} forceColorScheme="dark" env="test">
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path={path} element={element} />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
}

/**
 * Puts text into a field the way a paste does: one input event instead of one per character. Typing re-renders
 * the whole form on every key, which on a busy machine pushed the long form tests past the 5 s limit; use
 * `user.type` only where the keys themselves are what's under test.
 */
export async function enter(user: UserEvent, field: HTMLElement, text: string) {
  await user.click(field);
  await user.paste(text);
}

export type Stub = { status?: number; body: unknown };
/** A fetch mock: routes keyed "METHOD /path" (the path with no query). Unlisted requests fail the test. */
export function stubFetch(routes: Record<string, Stub | (() => Stub)>) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    const route = routes[key];
    if (!route) throw new Error(`unexpected request: ${key}`);
    const { status = 200, body } = typeof route === "function" ? route() : route;
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

export const project: Project = {
  id: "p1",
  name: "Acme app",
  sourceKind: "linear",
  sourceRef: "11111111-1111-4111-8111-111111111111",
  sourceParentRef: "22222222-2222-4222-8222-222222222222",
  repo: "acme/app",
  status: "active",
  specMd: "spec",
  contextMd: "context",
  policyMd: "policy",
  settings: { models: { readiness: "model-x" }, trace: true },
  icon: "pebble",
  description: "",
  links: [],
  archivedAt: null,
};

export function item(over: Partial<Item>): Item {
  return {
    id: "i1",
    projectId: "p1",
    sourceKind: "linear",
    externalId: "x1",
    externalKey: "ENG-1",
    externalUrl: "https://linear.app/acme/issue/ENG-1",
    title: "Add dark mode",
    state: "checking",
    path: "quick",
    pathReasons: ["small change"],
    openQuestions: [],
    threadId: "t1",
    costUsd: 0.0123,
    pendingSince: null,
    buildQueuedAt: null,
    updatedAt: Date.parse("2026-12-02T10:00:00Z"),
    createdAt: Date.parse("2026-12-02T09:00:00Z"),
    needsAttention: null,
    mergedAt: null,
    ...over,
  };
}

export function run(over: Partial<Run> = {}): Run {
  return {
    id: "r1",
    itemId: "i1",
    projectId: "p1",
    kind: "build",
    attempt: 1,
    status: "running",
    stage: "build",
    round: 1,
    branch: "phil/eng-1",
    prNumber: null,
    prUrl: null,
    draft: false,
    budgetUsd: 5,
    spentUsd: 1.5,
    question: null,
    questionKind: null,
    nudges: [],
    startedAt: Date.parse("2026-12-02T10:00:00Z"),
    endedAt: null,
    lastActivityAt: Date.parse("2026-12-02T10:13:40Z"),
    stageTimes: {},
    outcome: null,
    branchPushed: false,
    ...over,
  };
}

export function runEvent(id: number, text: string, over: Partial<RunEvent> = {}): RunEvent {
  return { id, runId: "r1", itemId: "i1", at: Date.parse("2026-12-02T10:05:00Z") + id * 1000, kind: "note", text, ...over };
}

export function runSummary(over: Partial<RunSummary> = {}): RunSummary {
  return {
    status: "running",
    stage: "build",
    startedAt: Date.parse("2026-12-02T10:00:00Z"),
    lastActivityAt: Date.parse("2026-12-02T10:13:40Z"),
    endedAt: null,
    spentUsd: 1.5,
    prUrl: null,
    draft: false,
    outcome: null,
    stuck: false,
    needsYou: false,
    ...over,
  };
}

export function call(over: Partial<ModelCall>): ModelCall {
  return {
    id: "m1",
    itemId: "i1",
    chatId: null,
    step: "readiness",
    model: "model-x",
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.01,
    gatewayLogId: null,
    at: 1,
    ...over,
  };
}

const WEEK_START = Date.parse("2026-11-30T00:00:00Z");
/** A GET /api/spend answer: this week $3.42 of $5, this month $9.10 of $25, nothing reached. */
export function spendResponse(over: Partial<SpendResponse> = {}): SpendResponse {
  return {
    status: {
      timezone: "UTC",
      reached: null,
      week: { spentUsd: 3.42, limitUsd: 5, holdsUsd: 0, start: WEEK_START, resetsAt: Date.parse("2026-12-07T00:00:00Z"), reached: false },
      month: { spentUsd: 9.1, limitUsd: 25, holdsUsd: 0, start: Date.parse("2026-12-01T00:00:00Z"), resetsAt: Date.parse("2027-01-01T00:00:00Z"), reached: false },
    },
    month: {
      byProject: [{ projectId: "p1", name: "householder-app", costUsd: 8.7, bySteps: { build: 6.1, triage: 0.4, converse: 2.2 } }],
      byStepModel: [
        { step: "review_strong", model: "model-x", costUsd: 4.1 },
        { step: "build", model: "model-x", costUsd: 2.9 },
      ],
    },
    week: { byProject: [], byStepModel: [] },
    ...over,
  };
}

/** The same, with the weekly limit reached. */
export function reachedSpend(): SpendResponse {
  const base = spendResponse();
  const reached = { limit: "week" as const, spentUsd: 5, limitUsd: 5, resetsAt: Date.parse("2026-12-07T00:00:00Z"), timezone: "UTC" };
  return { ...base, status: { ...base.status, reached, week: { ...base.status.week, spentUsd: 5, reached: true } } };
}

/** A WebSocket stand-in. Tests drive it with open(), receive() and drop(). */
export class FakeSocket {
  static instances: FakeSocket[] = [];
  static reset() {
    FakeSocket.instances = [];
  }
  static last() {
    return FakeSocket.instances[FakeSocket.instances.length - 1];
  }
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Record<string, unknown>[] = [];
  closed = false;
  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
    this.onclose?.();
  }
  open() {
    this.onopen?.();
  }
  receive(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop() {
    this.onclose?.();
  }
}
