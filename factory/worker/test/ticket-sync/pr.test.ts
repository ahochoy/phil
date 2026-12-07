import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, test, vi } from "vitest";
import {
  type Item,
  type ItemState,
  type Project,
  appendEvent,
  createProject,
  createRun,
  getItem,
  getRun,
  itemAttention,
  listEvents,
  setItem,
  updateRun,
  upsertItem,
} from "../../src/db/repo";
import { d1Sql } from "../../src/db/sql";
import type { PrClient } from "../../src/run/github-pr";
import { checkOpenPrs, prClosed } from "../../src/ticket-sync/pr";

const db = d1Sql(env.DB);
const NOW = 5_000_000;

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

// GitHub as the safety check sees it: each PR number's state, or an Error its lookup throws.
function fakeGithub(states: Map<number, { state: "open" | "closed"; merged: boolean; closedAt?: number | null } | Error>) {
  const looked: number[] = [];
  const github: PrClient = {
    async branchExists() {
      throw new Error("not used");
    },
    async openPullRequest() {
      throw new Error("not used");
    },
    async getPullRequest(_repo, n) {
      looked.push(n);
      const s = states.get(n);
      if (s === undefined) throw new Error(`no PR ${n}`);
      if (s instanceof Error) throw s;
      return { ...s };
    },
    async defaultBranch() {
      throw new Error("not used");
    },
    async commentOnPullRequest() {
      throw new Error("not used");
    },
  };
  return { github, looked };
}

async function setup() {
  const repo = `acme/shop-${crypto.randomUUID().slice(0, 8)}`;
  const project: Project = await createProject(db, {
    name: "PRs",
    sourceKind: "linear",
    sourceRef: crypto.randomUUID(),
    repo,
    status: "active",
    specMd: "",
    contextMd: "",
    policyMd: "",
    settings: {},
  });
  let n = 0;
  // An item in `state` whose run opened PR number `pr`.
  const withPr = async (state: ItemState, pr: number): Promise<{ item: Item; url: string; runId: string }> => {
    n++;
    const { item } = await upsertItem(db, project.id, {
      kind: "linear",
      externalId: `issue-${crypto.randomUUID()}`,
      externalKey: `ENG-${n}`,
      externalUrl: `https://linear.app/acme/issue/ENG-${n}`,
      title: "Gift wrap",
    });
    await setItem(db, item.id, { state });
    const run = await createRun(db, item, { attempt: 1, budgetUsd: 5, branch: `phil/eng-${n}` });
    const url = `https://github.com/${repo}/pull/${pr}`;
    await updateRun(db, run.id, { status: "pr_open", prNumber: pr, prUrl: url, prState: "open", branchPushed: true });
    return { item: (await getItem(db, item.id)) as Item, url, runId: run.id };
  };
  const queued = async (itemId: string) =>
    (
      await db.all<{ idempotency_key: string; kind: string; payload_json: string }>(
        "SELECT idempotency_key, kind, payload_json FROM ticket_updates WHERE item_id = ? ORDER BY seq",
        [itemId],
      )
    ).map((r) => [r.idempotency_key, r.kind, JSON.parse(r.payload_json)]);
  const stateOf = async (itemId: string) => ((await getItem(db, itemId)) as Item).state;
  return { project, withPr, queued, stateOf };
}

describe("prClosed", () => {
  test("a merged PR moves a pr_open item to merged and enqueues label removal, pr_merged and PR merged: <url>", async () => {
    const t = await setup();
    const pid = t.project.id;
    const { item, url, runId } = await t.withPr("pr_open", 11);

    expect(await prClosed(db, t.project, { number: 11, url, merged: true }, NOW)).toBe("recorded");

    expect(await t.stateOf(item.id)).toBe("merged");
    // The merge time is the `now` the close was recorded at, the same time as the runs' pr_closed_at.
    const merged = (await getItem(db, item.id)) as Item;
    expect(merged.mergedAt).toBe(NOW);
    expect(merged.updatedAt).toBe(NOW);
    expect(await getRun(db, runId)).toMatchObject({ prState: "merged", prClosedAt: NOW });
    expect(await t.queued(item.id)).toEqual([
      [`pr:${pid}:11:unlabel:phil-building`, "remove_label", { label: "phil-building" }],
      [`pr:${pid}:11:unlabel:phil-pr`, "remove_label", { label: "phil-pr" }],
      [`pr:${pid}:11:unlabel:phil-failed`, "remove_label", { label: "phil-failed" }],
      [`pr:${pid}:11:status`, "status", { step: "pr_merged" }],
      [`pr:${pid}:11:comment`, "comment", { body: `PR merged: ${url}` }],
    ]);
  });

  test("a webhook and the safety check for the same merge record it once and enqueue one comment", async () => {
    const t = await setup();
    const { item, url } = await t.withPr("pr_open", 12);

    // The webhook first, then a replay of it, then the safety check finding the PR merged.
    expect(await prClosed(db, t.project, { number: 12, url, merged: true }, NOW)).toBe("recorded");
    expect(await prClosed(db, t.project, { number: 12, url, merged: true }, NOW + 1)).toBe("already");
    const gh = fakeGithub(new Map([[12, { state: "closed", merged: true }]]));
    await checkOpenPrs(db, t.project, gh.github, NOW + 2);
    // Once recorded, the PR is no longer open: the check doesn't even ask.
    expect(gh.looked).toEqual([]);

    const rows = await t.queued(item.id);
    expect(rows.filter(([, kind]) => kind === "comment")).toHaveLength(1);
    expect(rows).toHaveLength(5);
  });

  test("a PR closed without merging leaves the item pr_open, adds phil-failed, comments, and the item needs attention (pr_closed)", async () => {
    const t = await setup();
    const pid = t.project.id;
    const { item, url, runId } = await t.withPr("pr_open", 13);

    expect(await prClosed(db, t.project, { number: 13, url, merged: false }, NOW)).toBe("recorded");

    expect(await t.stateOf(item.id)).toBe("pr_open");
    expect(await getRun(db, runId)).toMatchObject({ prState: "closed", prClosedAt: NOW });
    expect(await t.queued(item.id)).toEqual([
      [`pr:${pid}:13:label`, "add_label", { label: "phil-failed" }],
      [`pr:${pid}:13:comment`, "comment", { body: `PR closed without merging: ${url}. Needs a decision in the factory.` }],
    ]);
    expect((await listEvents(db, item.id)).map((e) => e.kind)).toEqual(["pr_closed"]);
    expect(await itemAttention(db, (await getItem(db, item.id)) as Item)).toBe("pr_closed");
  });

  test.each(["stopped", "dropped"] as const)(
    "a PR merged after its item was stopped or dropped still comments and enqueues pr_merged; the item keeps its state (%s)",
    async (state) => {
      const t = await setup();
      const pid = t.project.id;
      const { item, url } = await t.withPr(state, 14);

      expect(await prClosed(db, t.project, { number: 14, url, merged: true }, NOW)).toBe("recorded");

      expect(await t.stateOf(item.id)).toBe(state);
      expect(await t.queued(item.id)).toEqual([
        [`pr:${pid}:14:unlabel:phil-building`, "remove_label", { label: "phil-building" }],
        [`pr:${pid}:14:unlabel:phil-pr`, "remove_label", { label: "phil-pr" }],
        [`pr:${pid}:14:unlabel:phil-failed`, "remove_label", { label: "phil-failed" }],
        [`pr:${pid}:14:status`, "status", { step: "pr_merged" }],
        [`pr:${pid}:14:comment`, "comment", { body: `PR merged: ${url}` }],
      ]);
    },
  );

  test("a PR closed after its item was dropped only comments PR closed without merging: <url>.", async () => {
    const t = await setup();
    const pid = t.project.id;
    const { item, url, runId } = await t.withPr("dropped", 15);

    expect(await prClosed(db, t.project, { number: 15, url, merged: false }, NOW)).toBe("recorded");

    expect(await t.stateOf(item.id)).toBe("dropped");
    expect(await getRun(db, runId)).toMatchObject({ prState: "closed" });
    expect(await t.queued(item.id)).toEqual([[`pr:${pid}:15:comment`, "comment", { body: `PR closed without merging: ${url}.` }]]);
    expect((await listEvents(db, item.id)).map((e) => e.kind)).toEqual([]);
  });

  test.each([true, false])("a PR that merges or closes after its ticket was deleted is recorded, with nothing for the ticket (merged: %s)", async (merged) => {
    const t = await setup();
    const n = merged ? 19 : 20;
    const { item, url, runId } = await t.withPr("dropped", n);
    await appendEvent(db, item.id, "dropped", { reason: "deleted" });

    expect(await prClosed(db, t.project, { number: n, url, merged }, NOW)).toBe("recorded");

    expect(await getRun(db, runId)).toMatchObject({ prState: merged ? "merged" : "closed" });
    expect(await t.stateOf(item.id)).toBe("dropped");
    expect(await t.queued(item.id)).toEqual([]);
  });

  test("an older attempt's PR closing doesn't move or flag an item retried onto a newer PR", async () => {
    const t = await setup();
    const pid = t.project.id;
    // Stopped with its PR left open, then retried: the new attempt opened PR 18.
    const { item, url } = await t.withPr("stopped", 17);
    const second = await createRun(db, item, { attempt: 2, budgetUsd: 5, branch: "phil/eng-2" });
    await updateRun(db, second.id, { status: "pr_open", prNumber: 18, prUrl: url.replace(/17$/, "18"), prState: "open", branchPushed: true });
    await setItem(db, item.id, { state: "pr_open" });

    expect(await prClosed(db, t.project, { number: 17, url, merged: false }, NOW)).toBe("recorded");
    expect(await t.stateOf(item.id)).toBe("pr_open");
    expect(await t.queued(item.id)).toEqual([[`pr:${pid}:17:comment`, "comment", { body: `PR closed without merging: ${url}.` }]]);
    expect(await itemAttention(db, (await getItem(db, item.id)) as Item)).toBeNull();
  });

  // The item's first attempt opened PR `pr`; its second is a revision of that PR, still live.
  async function revising(t: Awaited<ReturnType<typeof setup>>, pr: number, status: "running" | "needs_you" = "running") {
    const opened = await t.withPr("pr_open", pr);
    const revision = await createRun(db, opened.item, { attempt: 2, budgetUsd: 5, branch: `phil/eng-${pr}`, kind: "revision", prNumber: pr, prUrl: opened.url, prState: "open" });
    await updateRun(db, revision.id, { status });
    await setItem(db, opened.item.id, { state: "building" });
    return { ...opened, revisionId: revision.id };
  }

  test.each(["running", "needs_you"] as const)("a merge while the item's revision of that PR is live (%s) moves the item to merged", async (status) => {
    const t = await setup();
    const pid = t.project.id;
    const { item, url, runId, revisionId } = await revising(t, 31, status);

    expect(await prClosed(db, t.project, { number: 31, url, merged: true }, NOW)).toBe("recorded");

    expect(await t.stateOf(item.id)).toBe("merged");
    expect(await getRun(db, runId)).toMatchObject({ prState: "merged" });
    expect(await getRun(db, revisionId)).toMatchObject({ prState: "merged" });
    expect((await t.queued(item.id)).at(-1)).toEqual([`pr:${pid}:31:comment`, "comment", { body: `PR merged: ${url}` }]);
  });

  test("a close while the item's revision of that PR runs puts the item back at pr_open, needing a decision", async () => {
    const t = await setup();
    const pid = t.project.id;
    const { item, url } = await revising(t, 32);

    expect(await prClosed(db, t.project, { number: 32, url, merged: false }, NOW)).toBe("recorded");

    expect(await t.stateOf(item.id)).toBe("pr_open");
    expect(await t.queued(item.id)).toEqual([
      [`pr:${pid}:32:label`, "add_label", { label: "phil-failed" }],
      [`pr:${pid}:32:comment`, "comment", { body: `PR closed without merging: ${url}. Needs a decision in the factory.` }],
    ]);
    expect(await itemAttention(db, (await getItem(db, item.id)) as Item)).toBe("pr_closed");
  });

  test("a building item whose live run isn't a revision of that PR isn't moved", async () => {
    const t = await setup();
    const { item, url } = await t.withPr("pr_open", 33);
    // A revision of the PR that already ended, while the item builds for some other reason.
    const ended = await createRun(db, item, { attempt: 2, budgetUsd: 5, branch: "phil/eng-33", kind: "revision", prNumber: 33, prUrl: url, prState: "open" });
    await updateRun(db, ended.id, { status: "failed" });
    await setItem(db, item.id, { state: "building" });

    expect(await prClosed(db, t.project, { number: 33, url, merged: true }, NOW)).toBe("recorded");
    expect(await t.stateOf(item.id)).toBe("building");
  });

  test("a waiting revision's place in the build queue goes with the merge", async () => {
    const t = await setup();
    const { item, url } = await t.withPr("pr_open", 34);
    await setItem(db, item.id, { buildQueuedAt: NOW - 1 });

    expect(await prClosed(db, t.project, { number: 34, url, merged: true }, NOW)).toBe("recorded");
    expect(await getItem(db, item.id)).toMatchObject({ state: "merged", buildQueuedAt: null });
  });

  test("the safety check finds a merge during a revision once, through the revision's run", async () => {
    const t = await setup();
    const { item, runId, revisionId } = await revising(t, 35);
    const gh = fakeGithub(new Map([[35, { state: "closed" as const, merged: true }]]));

    await checkOpenPrs(db, t.project, gh.github, NOW);
    await checkOpenPrs(db, t.project, gh.github, NOW + 1);

    // One PR, asked about once: the build's and the revision's runs are recorded together.
    expect(gh.looked).toEqual([35]);
    expect(await t.stateOf(item.id)).toBe("merged");
    expect(await getRun(db, runId)).toMatchObject({ prState: "merged" });
    expect(await getRun(db, revisionId)).toMatchObject({ prState: "merged" });
    expect((await t.queued(item.id)).filter(([, kind]) => kind === "comment")).toHaveLength(1);
  });

  test("a PR number no run of the project has is unknown and changes nothing", async () => {
    const t = await setup();
    const other = await setup();
    const { item, url } = await t.withPr("pr_open", 16);

    expect(await prClosed(db, t.project, { number: 99, url, merged: true }, NOW)).toBe("unknown");
    // Another project's PR of the same number is not this project's.
    expect(await prClosed(db, other.project, { number: 16, url, merged: true }, NOW)).toBe("unknown");

    expect(await t.stateOf(item.id)).toBe("pr_open");
    expect(await t.queued(item.id)).toEqual([]);
  });
});

describe("PRs opened before ticket sync (legacy)", () => {
  // Migration 0009 marks a run that already had a PR `legacy`, with when sync started (here NOW).
  const legacy = (runId: string) => updateRun(db, runId, { prState: "legacy", prSyncFrom: NOW });

  test("one that merged or closed before sync started is recorded quietly: the item moves, the ticket hears nothing", async () => {
    const t = await setup();
    const merged = await t.withPr("pr_open", 61);
    const closed = await t.withPr("pr_open", 62);
    await legacy(merged.runId);
    await legacy(closed.runId);
    const gh = fakeGithub(
      new Map([
        [61, { state: "closed" as const, merged: true, closedAt: NOW - 86_400_000 }],
        [62, { state: "closed" as const, merged: false, closedAt: NOW - 1 }],
      ]),
    );

    await checkOpenPrs(db, t.project, gh.github, NOW + 60_000);

    expect(gh.looked).toEqual([61, 62]);
    expect(await t.stateOf(merged.item.id)).toBe("merged");
    expect(await getRun(db, merged.runId)).toMatchObject({ prState: "merged", prClosedAt: NOW + 60_000 });
    expect(await getRun(db, closed.runId)).toMatchObject({ prState: "closed" });
    expect(await t.queued(merged.item.id)).toEqual([]);
    expect(await t.queued(closed.item.id)).toEqual([]);
    // Recorded: the next check doesn't ask again.
    await checkOpenPrs(db, t.project, gh.github, NOW + 120_000);
    expect(gh.looked).toEqual([61, 62]);
  });

  test("one still open when sync started that merges later gets the full set, from the safety check or the webhook", async () => {
    const t = await setup();
    const pid = t.project.id;
    const checked = await t.withPr("pr_open", 63);
    const hooked = await t.withPr("pr_open", 64);
    await legacy(checked.runId);
    await legacy(hooked.runId);
    const gh = fakeGithub(new Map([[63, { state: "closed" as const, merged: true, closedAt: NOW + 1 }]]));

    await checkOpenPrs(db, t.project, gh.github, NOW + 60_000);
    // The webhook reports a close as it happens.
    expect(await prClosed(db, t.project, { number: 64, url: hooked.url, merged: true }, NOW + 60_000)).toBe("recorded");

    for (const [n, x] of [[63, checked], [64, hooked]] as const) {
      expect(await t.stateOf(x.item.id)).toBe("merged");
      expect(await t.queued(x.item.id)).toEqual([
        [`pr:${pid}:${n}:unlabel:phil-building`, "remove_label", { label: "phil-building" }],
        [`pr:${pid}:${n}:unlabel:phil-pr`, "remove_label", { label: "phil-pr" }],
        [`pr:${pid}:${n}:unlabel:phil-failed`, "remove_label", { label: "phil-failed" }],
        [`pr:${pid}:${n}:status`, "status", { step: "pr_merged" }],
        [`pr:${pid}:${n}:comment`, "comment", { body: `PR merged: ${x.url}` }],
      ]);
    }
  });
});

describe("checkOpenPrs", () => {
  test("one PR lookup failing doesn't stop the others", async () => {
    const t = await setup();
    const a = await t.withPr("pr_open", 21);
    const b = await t.withPr("pr_open", 22);
    const c = await t.withPr("pr_open", 23);
    const gh = fakeGithub(
      new Map<number, { state: "open" | "closed"; merged: boolean } | Error>([
        [21, new Error("GitHub pull request lookup failed: 502")],
        [22, { state: "closed", merged: true }],
        [23, { state: "open", merged: false }],
      ]),
    );

    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await checkOpenPrs(db, t.project, gh.github, NOW);
      expect(logged).toHaveBeenCalledWith("ticket_sync.pr_check_failed", expect.objectContaining({ prNumber: 21 }));
    } finally {
      logged.mockRestore();
    }

    expect(gh.looked).toEqual([21, 22, 23]);
    expect(await t.stateOf(a.item.id)).toBe("pr_open");
    expect(await t.stateOf(b.item.id)).toBe("merged");
    expect(await t.stateOf(c.item.id)).toBe("pr_open");
    expect(await t.queued(a.item.id)).toEqual([]);
    expect(await t.queued(c.item.id)).toEqual([]);
  });
});
