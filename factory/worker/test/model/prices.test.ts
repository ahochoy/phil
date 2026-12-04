import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { d1Sql } from "../../src/db/sql";
import {
  FALLBACK_PRICE,
  PRICE_LIST_MAX_AGE_MS,
  PRICE_LIST_RETRY_MS,
  PRICE_LIST_URL,
  cachedPrice,
  parsePriceList,
  priceFor,
  resetPriceCache,
  warmPrices,
} from "../../src/model/prices";

const db = d1Sql(env.DB);

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

beforeEach(async () => {
  resetPriceCache();
  await db.run("DELETE FROM price_list", []);
});

const SONNET = "anthropic/claude-sonnet-5.5";
const LIST = {
  data: [
    { id: SONNET, pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000001", input_cache_write: "0.0000025" } },
    { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
  ],
};

// A fetch that answers the price list URL with `body` (or fails), counting calls.
function listFetch(body: unknown = LIST, status = 200) {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    if (body instanceof Error) throw body;
    return Response.json(body, { status });
  }) as typeof fetch;
  return { calls, impl };
}

describe("parsePriceList", () => {
  test("reads per-token decimal strings; cache rates default to the input rate", () => {
    const prices = parsePriceList({
      data: [
        { id: "a/one", pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375" } },
        { id: "b/two", pricing: { prompt: "0.000001", completion: "0.000002" } },
      ],
    });
    expect(prices.get("a/one")).toEqual({ in: 3e-6, out: 1.5e-5, cacheRead: 3e-7, cacheWrite: 3.75e-6 });
    expect(prices.get("b/two")).toEqual({ in: 1e-6, out: 2e-6, cacheRead: 1e-6, cacheWrite: 1e-6 });
  });

  test("takes the highest of the base price and its overrides, so an estimate never undercuts", () => {
    const prices = parsePriceList({
      data: [
        {
          id: "long/context",
          pricing: {
            prompt: "0.0000025",
            completion: "0.00001",
            input_cache_read: "0.00000025",
            overrides: [
              { min_prompt_tokens: 200000, prompt: "0.000005", completion: "0.00002" },
              { utc_start: 0, utc_end: 600, prompt: "0.000001" },
            ],
          },
        },
      ],
    });
    expect(prices.get("long/context")).toEqual({ in: 5e-6, out: 2e-5, cacheRead: 2.5e-7, cacheWrite: 5e-6 });
  });

  test("leaves out entries with no usable prompt or completion price, and anything that isn't the list", () => {
    const prices = parsePriceList({
      data: [
        { id: "router", pricing: { prompt: "-1", completion: "-1" } },
        { id: "half", pricing: { prompt: "0.000001" } },
        { id: "words", pricing: { prompt: "free", completion: "0" } },
        { id: "", pricing: { prompt: "0.1", completion: "0.1" } },
        { pricing: { prompt: "0.1", completion: "0.1" } },
        "junk",
        { id: "free/model", pricing: { prompt: "0", completion: "0" } },
      ],
    });
    expect([...prices.keys()]).toEqual(["free/model"]);
    expect(parsePriceList(null).size).toBe(0);
    expect(parsePriceList({ data: "x" }).size).toBe(0);
  });
});

describe("priceFor", () => {
  test("with no list anywhere, fetches OpenRouter's list, stores it, and answers from it", async () => {
    const { calls, impl } = listFetch();
    expect(await priceFor(SONNET, { db, fetchImpl: impl, now: () => 1000 })).toEqual({
      price: { in: 2e-6, out: 1e-5, cacheRead: 1e-7, cacheWrite: 2.5e-6 },
      listed: true,
    });
    expect(calls).toEqual([PRICE_LIST_URL]);
    const row = await db.first<{ fetched_at: number }>("SELECT fetched_at FROM price_list WHERE id = 1", []);
    expect(row?.fetched_at).toBe(1000);

    // Fresh: no second fetch. A model the list doesn't price (or doesn't have) gets the fallback.
    expect(await priceFor("openrouter/auto", { db, fetchImpl: impl, now: () => 2000 })).toEqual({ price: FALLBACK_PRICE, listed: false });
    expect(await priceFor("someone/new-model", { db, fetchImpl: impl, now: () => 2000 })).toEqual({ price: FALLBACK_PRICE, listed: false });
    expect(calls).toHaveLength(1);
    expect(cachedPrice(SONNET)).toEqual({ in: 2e-6, out: 1e-5, cacheRead: 1e-7, cacheWrite: 2.5e-6 });
  });

  test("a new isolate reads the stored list without fetching", async () => {
    await priceFor(SONNET, { db, fetchImpl: listFetch().impl, now: () => 1000 });
    resetPriceCache();
    const { calls, impl } = listFetch();
    expect((await priceFor(SONNET, { db, fetchImpl: impl, now: () => 5000 })).listed).toBe(true);
    expect(calls).toEqual([]);

    resetPriceCache();
    await warmPrices(db);
    expect(cachedPrice(SONNET)).toEqual({ in: 2e-6, out: 1e-5, cacheRead: 1e-7, cacheWrite: 2.5e-6 });
  });

  test("a day-old list is used as is while a refresh runs in the background", async () => {
    await priceFor(SONNET, { db, fetchImpl: listFetch().impl, now: () => 0 });
    const cheaper = { data: [{ id: SONNET, pricing: { prompt: "0.000001", completion: "0.000005" } }] };
    const { calls, impl } = listFetch(cheaper);
    const waited: Promise<unknown>[] = [];
    const later = PRICE_LIST_MAX_AGE_MS + 1;
    const first = await priceFor(SONNET, { db, fetchImpl: impl, now: () => later, waitUntil: (p) => waited.push(p) });
    expect(first.price.in).toBe(2e-6);
    expect(waited).toHaveLength(1);
    await Promise.all(waited);
    expect(calls).toHaveLength(1);
    expect((await priceFor(SONNET, { db, fetchImpl: impl, now: () => later })).price.in).toBe(1e-6);
    // Without waitUntil a stale list is used and no refresh is started (nothing left floating).
    resetPriceCache();
    await db.run("UPDATE price_list SET fetched_at = 0", []);
    const quiet = listFetch();
    expect((await priceFor(SONNET, { db, fetchImpl: quiet.impl, now: () => later })).listed).toBe(true);
    expect(quiet.calls).toEqual([]);
  });

  test("a failed fetch gives the fallback, and the next try waits PRICE_LIST_RETRY_MS", async () => {
    for (const failing of [listFetch(new Error("network down")), listFetch({ error: "no" }, 503), listFetch({ data: [] })]) {
      resetPriceCache();
      expect(await priceFor(SONNET, { db, fetchImpl: failing.impl, now: () => 1000 })).toEqual({ price: FALLBACK_PRICE, listed: false });
      expect(await priceFor(SONNET, { db, fetchImpl: failing.impl, now: () => 1000 + PRICE_LIST_RETRY_MS - 1 })).toEqual({ price: FALLBACK_PRICE, listed: false });
      expect(failing.calls).toHaveLength(1);
    }
    const ok = listFetch();
    expect((await priceFor(SONNET, { db, fetchImpl: ok.impl, now: () => 1000 + PRICE_LIST_RETRY_MS })).listed).toBe(true);
    expect(ok.calls).toHaveLength(1);
  });

  test("a model named like an Object member gets the fallback", async () => {
    await priceFor(SONNET, { db, fetchImpl: listFetch().impl, now: () => 0 });
    for (const model of ["__proto__", "constructor", "toString"]) {
      expect(await priceFor(model, { db, fetchImpl: listFetch().impl, now: () => 1 })).toEqual({ price: FALLBACK_PRICE, listed: false });
    }
  });
});
