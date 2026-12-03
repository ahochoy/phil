import { MantineProvider } from "@mantine/core";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { vi } from "vitest";
import type { Item, ModelCall, Project } from "../api";

export function renderRoute(element: ReactElement, path: string, url = path) {
  return render(
    <MantineProvider>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path={path} element={element} />
        </Routes>
      </MemoryRouter>
    </MantineProvider>,
  );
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
