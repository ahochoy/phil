// USD per token. Used only when OpenRouter does not report usage.cost.
export const PRICES: Record<string, { in: number; out: number; cacheRead: number; cacheWrite: number }> = {
  "anthropic/claude-sonnet-5.5": { in: 2e-6, out: 1e-5, cacheRead: 1e-7, cacheWrite: 2.5e-6 },
  "anthropic/claude-haiku-5.5": { in: 1e-7, out: 5e-7, cacheRead: 1e-8, cacheWrite: 1.25e-7 },
};
