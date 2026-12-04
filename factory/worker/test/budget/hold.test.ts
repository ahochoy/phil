import { afterEach, describe, expect, test, vi } from "vitest";
import {
  FactoryBudgetError,
  FactoryBudgetUnavailableError,
  holdEstimateUsd,
  refusalText,
  withFactoryHold,
} from "../../src/budget/hold";
import type { Refusal } from "../../src/budget/ledger";
import { FALLBACK_PRICE } from "../../src/model/prices";
import { WEEK_REFUSAL, fakeLedger } from "../support/fake-ledger";

afterEach(() => {
  vi.restoreAllMocks();
});

const MONTH_REFUSAL: Refusal = { limit: "month", spentUsd: 30, limitUsd: 25, resetsAt: Date.UTC(2027, 0, 1), timezone: "UTC" };
const H = { model: "unlisted/model", inputChars: 2000, who: { projectId: "p1", itemId: "i1" } };

describe("holdEstimateUsd", () => {
  test("holdEstimateUsd uses input chars / 2 and 4,000 output tokens", () => {
    expect(holdEstimateUsd("unlisted/model", 2000)).toBeCloseTo(1000 * FALLBACK_PRICE.in + 4000 * FALLBACK_PRICE.out);
  });

  test("odd input lengths round the token count up", () => {
    expect(holdEstimateUsd("unlisted/model", 3)).toBeCloseTo(2 * FALLBACK_PRICE.in + 4000 * FALLBACK_PRICE.out);
  });
});

describe("withFactoryHold", () => {
  test("a refused reserve throws FactoryBudgetError and never calls the model", async () => {
    const fake = fakeLedger();
    fake.refuse = WEEK_REFUSAL;
    const call = vi.fn(async () => ({ value: "x", costUsd: 0.01 }));
    const err = await withFactoryHold(fake.ledger, H, call).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FactoryBudgetError);
    expect((err as FactoryBudgetError).refusal).toEqual(WEEK_REFUSAL);
    expect(call).not.toHaveBeenCalled();
    expect(fake.calls.map((c) => c.op)).toEqual(["reserve"]);
  });

  test("a reserve that throws is FactoryBudgetUnavailableError", async () => {
    const fake = fakeLedger();
    fake.fail.reserve = new Error("Network connection lost.");
    const call = vi.fn(async () => ({ value: "x", costUsd: 0.01 }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const err = await withFactoryHold(fake.ledger, H, call).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FactoryBudgetUnavailableError);
    expect(err).not.toBeInstanceOf(FactoryBudgetError);
    expect(call).not.toHaveBeenCalled();
  });

  test("a call that throws releases its hold; one that succeeds settles its cost", async () => {
    const fake = fakeLedger();
    const boom = new Error("provider 500");
    await expect(withFactoryHold(fake.ledger, H, async () => Promise.reject(boom))).rejects.toBe(boom);
    expect(await withFactoryHold(fake.ledger, H, async () => ({ value: "ok", costUsd: 0.0123 }))).toBe("ok");
    expect(fake.calls).toEqual([
      { op: "reserve", estimateUsd: holdEstimateUsd(H.model, H.inputChars), who: H.who, exempt: false },
      { op: "release", id: "hold-1" },
      { op: "reserve", estimateUsd: holdEstimateUsd(H.model, H.inputChars), who: H.who, exempt: false },
      { op: "settle", id: "hold-2", usd: 0.0123 },
    ]);
  });

  test("settle runs only after the wrapped call has finished", async () => {
    const fake = fakeLedger();
    const order: string[] = [];
    fake.onSettle = async () => {
      order.push("settle");
    };
    await withFactoryHold(fake.ledger, H, async () => {
      await new Promise((r) => setTimeout(r, 5));
      order.push("recorded");
      return { value: 1, costUsd: 0.5 };
    });
    expect(order).toEqual(["recorded", "settle"]);
  });

  test("an exempt hold is reserved as exempt and isn't refused", async () => {
    const fake = fakeLedger();
    fake.refuse = WEEK_REFUSAL;
    expect(await withFactoryHold(fake.ledger, { ...H, exempt: true }, async () => ({ value: "ok", costUsd: 0.001 }))).toBe("ok");
    expect(fake.calls[0]).toMatchObject({ op: "reserve", exempt: true });
    expect(fake.calls[1]).toEqual({ op: "settle", id: "hold-1", usd: 0.001 });
  });

  test("a failing settle or release is logged, never thrown", async () => {
    const fake = fakeLedger();
    fake.fail.settle = new Error("settle lost");
    fake.fail.release = new Error("release lost");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await withFactoryHold(fake.ledger, H, async () => ({ value: "ok", costUsd: 0.01 }))).toBe("ok");
    const boom = new Error("provider 500");
    await expect(withFactoryHold(fake.ledger, H, async () => Promise.reject(boom))).rejects.toBe(boom);
    expect(logged.mock.calls.map((c) => c[0])).toEqual(["budget.settle_failed", "budget.release_failed"]);
  });
});

describe("refusalText", () => {
  test("the weekly copy for a paused item, a waiting item and the chat", () => {
    expect(refusalText(WEEK_REFUSAL, "paused")).toBe(
      "Paused: this week's budget ($5.00) is reached. It resets Monday 00:00, or raise the limit in Settings.",
    );
    expect(refusalText(WEEK_REFUSAL, "waiting")).toBe("Waiting for budget: this week's $5.00 limit is nearly used (resets Monday).");
    expect(refusalText(WEEK_REFUSAL, "chat")).toBe(
      "The factory's weekly budget ($5.00) is reached, so I can't answer until it resets on Monday or the limit is raised in Settings.",
    );
  });

  test("the monthly copy says this month, monthly and the 1st", () => {
    expect(refusalText(MONTH_REFUSAL, "paused")).toBe(
      "Paused: this month's budget ($25.00) is reached. It resets the 1st at 00:00, or raise the limit in Settings.",
    );
    expect(refusalText(MONTH_REFUSAL, "waiting")).toBe("Waiting for budget: this month's $25.00 limit is nearly used (resets the 1st).");
    expect(refusalText(MONTH_REFUSAL, "chat")).toBe(
      "The factory's monthly budget ($25.00) is reached, so I can't answer until it resets on the 1st or the limit is raised in Settings.",
    );
  });
});
