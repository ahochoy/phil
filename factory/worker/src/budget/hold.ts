// Holds money with the factory's Ledger around one of Phil's own model calls (a judgement call or a chat
// turn). The hold is an estimate; the settle replaces it with what the call actually cost.
//
// Order matters for money: the wrapped call records its cost in D1 (recordModelCall) and only then
// returns, so settle always lands after the model_calls row. The Ledger periodically replaces its spend
// with the D1 sum, and a settle that arrived before its row would drop out of spend until the next
// recompute.
//
// An unreachable Ledger fails closed: the call doesn't go out, and the caller gets a retryable
// FactoryBudgetUnavailableError, never a budget stop.
//
// This module imports nothing from ledger.ts but types, so the judge (and the Node-bundled evals that
// run it) never load the Durable Object's code.
import type { Env } from "../env";
import { FALLBACK_PRICE, cachedPrice } from "../model/prices";
import type { LedgerPort, Refusal, Who } from "./ledger";

/** The factory's one Ledger. */
export function ledgerFor(env: Env): LedgerPort {
  return env.LEDGER.getByName("factory");
}

// Output tokens a hold assumes. Judge and chat calls send no max_tokens, so this is only a guess; the
// settle corrects it.
export const HOLD_OUTPUT_TOKENS = 4_000;

export const BUDGET_UNAVAILABLE_TEXT = "Phil couldn't check the budget just now; try again in a moment.";

/** Thrown, before any model call, when the factory's weekly or monthly limit is reached. */
export class FactoryBudgetError extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusalText(refusal, "paused"));
    this.name = "FactoryBudgetError";
  }
}

/** Thrown, before any model call, when the Ledger can't be reached. Retryable; not a budget stop. */
export class FactoryBudgetUnavailableError extends Error {
  constructor(cause?: unknown) {
    super(BUDGET_UNAVAILABLE_TEXT, { cause });
    this.name = "FactoryBudgetUnavailableError";
  }
}

/** The hold for a call: input chars ÷ 2 as tokens at the input price, plus 4,000 output tokens. */
export function holdEstimateUsd(model: string, inputChars: number): number {
  const price = cachedPrice(model) ?? FALLBACK_PRICE;
  return Math.ceil(Math.max(0, inputChars) / 2) * price.in + HOLD_OUTPUT_TOKENS * price.out;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Reserves a hold, runs `call`, then settles the hold with the cost `call` returns, or releases it if
 * `call` throws. `call` must record its cost (recordModelCall) before it returns. A refused reserve
 * throws FactoryBudgetError and a reserve that throws FactoryBudgetUnavailableError, both without
 * running `call`. A failing settle or release is logged, never thrown: the call already happened, and
 * the Ledger's recompute from D1 and the hold's expiry catch it up.
 */
export async function withFactoryHold<T>(
  ledger: LedgerPort,
  h: { model: string; inputChars: number; who: Who; exempt?: boolean },
  call: () => Promise<{ value: T; costUsd: number }>,
): Promise<T> {
  let reservation: Awaited<ReturnType<LedgerPort["reserve"]>>;
  try {
    reservation = await ledger.reserve(holdEstimateUsd(h.model, h.inputChars), h.who, { exempt: h.exempt ?? false });
  } catch (err) {
    console.error("budget.reserve_failed", { who: h.who, error: message(err) });
    throw new FactoryBudgetUnavailableError(err);
  }
  if (!reservation.ok) {
    const { limit, spentUsd, limitUsd, resetsAt, timezone } = reservation;
    throw new FactoryBudgetError({ limit, spentUsd, limitUsd, resetsAt, timezone });
  }
  const holdId = reservation.id;

  let result: { value: T; costUsd: number };
  try {
    result = await call();
  } catch (err) {
    try {
      await ledger.release(holdId);
    } catch (releaseErr) {
      console.error("budget.release_failed", { holdId, who: h.who, error: message(releaseErr) });
    }
    throw err;
  }
  try {
    await ledger.settle(holdId, result.costUsd);
  } catch (err) {
    console.error("budget.settle_failed", { holdId, who: h.who, costUsd: result.costUsd, error: message(err) });
  }
  return result.value;
}

const PERIOD_WORDS = {
  week: { this: "this week's", adjective: "weekly", day: "Monday", at: "Monday 00:00" },
  month: { this: "this month's", adjective: "monthly", day: "the 1st", at: "the 1st at 00:00" },
} as const;

/** The copy for a refusal: an item paused or waiting for the budget, or the chat's fixed reply. */
export function refusalText(r: Refusal, form: "paused" | "waiting" | "chat"): string {
  const p = PERIOD_WORDS[r.limit];
  const amount = `$${r.limitUsd.toFixed(2)}`;
  switch (form) {
    case "paused":
      return `Paused: ${p.this} budget (${amount}) is reached. It resets ${p.at}, or raise the limit in Settings.`;
    case "waiting":
      return `Waiting for budget: ${p.this} ${amount} limit is nearly used (resets ${p.day}).`;
    case "chat":
      return `The factory's ${p.adjective} budget (${amount}) is reached, so I can't answer until it resets on ${p.day} or the limit is raised in Settings.`;
  }
}
