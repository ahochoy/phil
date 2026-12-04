import type { LedgerPort, LedgerStatus, Refusal, Who } from "../../src/budget/ledger";

export type LedgerCall =
  | { op: "reserve"; estimateUsd: number; who: Who; exempt: boolean }
  | { op: "settle"; id: string; usd: number }
  | { op: "release"; id: string }
  | { op: "canStart"; estimateUsd: number; who: Who };

export type FakeLedger = {
  ledger: LedgerPort;
  calls: LedgerCall[];
  // Set to refuse every non-exempt reserve, and every canStart, with this refusal.
  refuse: Refusal | null;
  // Set to make reserve (or settle, release, canStart) throw, as an unreachable Ledger does.
  fail: { reserve?: Error; settle?: Error; release?: Error; canStart?: Error };
  // Runs at the start of each settle, before it is recorded, so a test can look at what is stored then.
  onSettle?: (id: string, usd: number) => Promise<void>;
};

export const WEEK_REFUSAL: Refusal = { limit: "week", spentUsd: 5.2, limitUsd: 5, resetsAt: Date.UTC(2026, 11, 7), timezone: "UTC" };

const STATUS: LedgerStatus = {
  week: { spentUsd: 0, limitUsd: 5, holdsUsd: 0, start: 0, resetsAt: 0, reached: false },
  month: { spentUsd: 0, limitUsd: 25, holdsUsd: 0, start: 0, resetsAt: 0, reached: false },
  timezone: "UTC",
  reached: null,
};

/** A Ledger stand-in for tests: always approves unless told to refuse or fail, and records every call. */
export function fakeLedger(): FakeLedger {
  let next = 0;
  const fake: FakeLedger = {
    calls: [],
    refuse: null,
    fail: {},
    ledger: {
      async reserve(estimateUsd: number, who: Who, opts?: { exempt?: boolean }) {
        if (fake.fail.reserve) throw fake.fail.reserve;
        const exempt = opts?.exempt === true;
        fake.calls.push({ op: "reserve", estimateUsd, who, exempt });
        if (fake.refuse && !exempt) return { ok: false as const, ...fake.refuse };
        return { ok: true as const, id: `hold-${++next}` };
      },
      async settle(id: string, usd: number) {
        await fake.onSettle?.(id, usd);
        if (fake.fail.settle) throw fake.fail.settle;
        fake.calls.push({ op: "settle", id, usd });
      },
      async release(id: string) {
        if (fake.fail.release) throw fake.fail.release;
        fake.calls.push({ op: "release", id });
      },
      async canStart(estimateUsd: number, who: Who) {
        if (fake.fail.canStart) throw fake.fail.canStart;
        fake.calls.push({ op: "canStart", estimateUsd, who });
        return fake.refuse ? { ok: false as const, ...fake.refuse } : { ok: true as const };
      },
      async status() {
        return STATUS;
      },
    },
  };
  return fake;
}
