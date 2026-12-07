import type { RunStage, RunStatus } from "./api";

/** A link target is used only when it parses as http: or https:; anything else is shown as text. */
export function safeHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Why an item needs attention, and what to do about it. `@phil` is plain text here, not a mention. */
export function attentionReason(attention: "check_failed" | "parked" | "pr_closed"): string {
  if (attention === "pr_closed") return "PR closed without merging. Retry or stop.";
  return attention === "parked"
    ? "Checking failed too many times in a row. Say @phil recheck on the ticket to try again."
    : "The last check failed. Say @phil recheck on the ticket to try again.";
}

export const formatCost = (usd: number) => `$${usd.toFixed(4)}`;
/** A whole-cents amount, for money the user types or reads as a budget. */
export const formatUsd = (usd: number) => `$${usd.toFixed(2)}`;

/** "20 s", "14 min", "1 h 5 min" (whole hours: "2 h"). Rounds down; a negative span counts as zero. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest === 0 ? `${Math.floor(minutes / 60)} h` : `${Math.floor(minutes / 60)} h ${rest} min`;
}
export const formatClock = (ms: number) => new Date(ms).toLocaleTimeString();

const pad = (n: number) => String(n).padStart(2, "0");
/** A running timer: "14:32", or "1:05:09" past an hour. */
export function formatTimer(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
/** "9:05": a feed line's time, in the browser's time. */
export function formatFeedTime(at: number): string {
  const d = new Date(at);
  return `${d.getHours()}:${pad(d.getMinutes())}`;
}

/** A run still going (or waiting for its turn or for the user): the pages keep polling it. */
export const isActiveRun = (status: RunStatus) => status === "queued" || status === "running" || status === "needs_you";
/** A run that hasn't ended: an active one, or one held while its project is paused. It can be stopped (and, once started, nudged). Matches LIVE_STATUSES in the worker's run/contract.ts. */
export const isLiveRun = (status: RunStatus) => isActiveRun(status) || status === "held";
/** A running build with no sign of life for this long looks stuck. Matches STUCK_AFTER_MS in the worker's db/repo.ts. */
export const STUCK_AFTER_MS = 300_000;
export const STAGE_LABEL: Record<RunStage, string> = { setup: "Setup", plan: "Plan", build: "Build", review: "Review", pr: "PR" };
/** "Mon 7 Dec 00:00 (UTC)": a reset time as the budget's timezone reads it, not the browser's. */
export function formatReset(ms: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(ms);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("weekday")} ${part("day")} ${part("month")} ${part("hour")}:${part("minute")} (${timezone})`;
}
export const formatTime = (ms: number) => new Date(ms).toLocaleString();
export const formatPath = (path: string | null) => (path ? path.replace("_", " ") : "–");
