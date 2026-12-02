/** A link target is used only when it parses as http: or https:; anything else is shown as text. */
export function safeHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export const formatCost = (usd: number) => `$${usd.toFixed(4)}`;
export const formatTime = (ms: number) => new Date(ms).toLocaleString();
export const formatPath = (path: string | null) => (path ? path.replace("_", " ") : "–");
