// Model prices in USD per token, from OpenRouter's public model list (the rates OpenRouter bills at;
// every model call goes through OpenRouter). Used to estimate a build's model calls before they go out
// (the budget reservation) and to cost a call whose response reported no cost. Real spend is always
// OpenRouter's reported usage.cost when there is one.
//
// The list is kept in D1 (price_list, one row) and in memory per isolate. It is fetched again once it
// is a day old: a stale list is used meanwhile and refreshed in the background; with no list at all
// the fetch is awaited (bounded). A model missing from the list, or no list, gets FALLBACK_PRICE.
import type { SqlDb } from "../db/sql";

export type Price = { in: number; out: number; cacheRead: number; cacheWrite: number };

// For a model with no listed price; deliberately on the high side (above any listed Anthropic model).
export const FALLBACK_PRICE: Price = { in: 15e-6, out: 75e-6, cacheRead: 1.5e-6, cacheWrite: 18.75e-6 };

export const PRICE_LIST_URL = "https://openrouter.ai/api/v1/models";
// The list is fetched again once it is this old.
export const PRICE_LIST_MAX_AGE_MS = 24 * 3600_000;
// After a failed fetch, the next try waits this long.
export const PRICE_LIST_RETRY_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 5_000;
// The model list is a few hundred KB; anything far bigger isn't it.
const MAX_LIST_BYTES = 8 * 1024 * 1024;

export type PriceSource = {
  db: SqlDb;
  fetchImpl?: typeof fetch;
  now?: () => number;
  // For a refresh that runs after the caller has its answer; without it a stale list is used as is.
  waitUntil?: (p: Promise<unknown>) => void;
};

type Book = { prices: Map<string, Price>; fetchedAt: number };

// Per isolate: the list last loaded or fetched, and when a fetch last failed.
let memory: Book | null = null;
let lastFailedAt: number | null = null;
let refreshing: Promise<void> | null = null;

/** Forgets the in-memory list (tests). */
export function resetPriceCache(): void {
  memory = null;
  lastFailedAt = null;
  refreshing = null;
}

/**
 * The price of `model`, and whether it came from the list. Loads the list from D1 if this isolate has
 * none, and fetches it from OpenRouter when it is missing or a day old (see the file comment).
 */
export async function priceFor(model: string, source: PriceSource): Promise<{ price: Price; listed: boolean }> {
  const now = source.now ?? Date.now;
  if (memory === null) memory = await loadStored(source.db);
  const stale = memory === null || now() - memory.fetchedAt >= PRICE_LIST_MAX_AGE_MS;
  // Awaited with no list at all; handed to waitUntil with a stale one; skipped when neither applies.
  const mayTry = lastFailedAt === null || now() - lastFailedAt >= PRICE_LIST_RETRY_MS;
  if (stale && mayTry && (memory === null || source.waitUntil)) {
    const refresh = (refreshing ??= refreshList(source).finally(() => {
      refreshing = null;
    }));
    if (memory === null) await refresh;
    else source.waitUntil?.(refresh);
  }
  const listed = memory !== null && memory.prices.has(model) ? memory.prices.get(model) : undefined;
  return listed ? { price: listed, listed: true } : { price: FALLBACK_PRICE, listed: false };
}

/** The listed price of `model` from this isolate's list in memory only, or undefined. */
export function cachedPrice(model: string): Price | undefined {
  return memory?.prices.get(model);
}

/** Loads the stored list into this isolate's memory if it has none (no network). Never throws. */
export async function warmPrices(db: SqlDb): Promise<void> {
  if (memory !== null) return;
  try {
    memory = await loadStored(db);
  } catch (cause) {
    console.warn({ event: "prices.load_failed", error: cause instanceof Error ? cause.name : "unknown" });
  }
}

/**
 * Reads OpenRouter's model list (`{data: [{id, pricing: {prompt, completion, input_cache_read,
 * input_cache_write, overrides?}}]}`, prices as decimal strings per token) into prices per model id.
 * Each rate is the highest of the base price and its overrides (long-context and time-of-day rates),
 * so an estimate never undercuts. Entries with a missing, negative or non-numeric prompt or completion
 * price (routers, variable pricing) are left out; missing cache rates fall back to the input rate.
 */
export function parsePriceList(json: unknown): Map<string, Price> {
  const prices = new Map<string, Price>();
  const data = isObject(json) && Array.isArray(json.data) ? json.data : [];
  for (const entry of data) {
    if (!isObject(entry) || typeof entry.id !== "string" || entry.id === "" || !isObject(entry.pricing)) continue;
    const tiers = [entry.pricing, ...(Array.isArray(entry.pricing.overrides) ? entry.pricing.overrides.filter(isObject) : [])];
    const highest = (key: string): number | undefined => {
      let best: number | undefined;
      for (const tier of tiers) {
        const value = rate(tier[key]);
        if (value !== undefined) best = best === undefined ? value : Math.max(best, value);
      }
      return best;
    };
    const input = rate(entry.pricing.prompt) === undefined ? undefined : highest("prompt");
    const output = rate(entry.pricing.completion) === undefined ? undefined : highest("completion");
    if (input === undefined || output === undefined) continue;
    prices.set(entry.id, { in: input, out: output, cacheRead: highest("input_cache_read") ?? input, cacheWrite: highest("input_cache_write") ?? input });
  }
  return prices;
}

async function refreshList(source: PriceSource): Promise<void> {
  const now = source.now ?? Date.now;
  try {
    const response = await (source.fetchImpl ?? fetch)(PRICE_LIST_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`price list answered ${response.status}`);
    const text = await response.text();
    if (text.length > MAX_LIST_BYTES) throw new Error("price list too large");
    const prices = parsePriceList(JSON.parse(text));
    if (prices.size === 0) throw new Error("price list had no prices");
    const fetchedAt = now();
    memory = { prices, fetchedAt };
    await source.db.run(
      "INSERT INTO price_list (id, prices, fetched_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET prices = excluded.prices, fetched_at = excluded.fetched_at",
      [JSON.stringify(Object.fromEntries(prices)), fetchedAt],
    );
    console.log({ event: "prices.refreshed", models: prices.size });
  } catch (cause) {
    lastFailedAt = now();
    console.warn({ event: "prices.refresh_failed", error: cause instanceof Error ? cause.message.slice(0, 120) : "unknown" });
  }
}

async function loadStored(db: SqlDb): Promise<Book | null> {
  const row = await db.first<{ prices: string; fetched_at: number }>("SELECT prices, fetched_at FROM price_list WHERE id = 1", []);
  if (!row) return null;
  try {
    const stored: unknown = JSON.parse(row.prices);
    if (!isObject(stored)) return null;
    const prices = new Map<string, Price>();
    for (const [model, value] of Object.entries(stored)) {
      if (!isObject(value)) continue;
      const price = { in: rate(value.in), out: rate(value.out), cacheRead: rate(value.cacheRead), cacheWrite: rate(value.cacheWrite) };
      if (price.in === undefined || price.out === undefined || price.cacheRead === undefined || price.cacheWrite === undefined) continue;
      prices.set(model, price as Price);
    }
    return { prices, fetchedAt: row.fetched_at };
  } catch {
    return null;
  }
}

/** A finite, non-negative per-token rate from a number or decimal string, or undefined. */
function rate(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
