// Calendar week (Monday 00:00) and month (1st 00:00) periods in an IANA timezone.
// Intl only, no date library. Boundaries are local midnight, so DST changes inside a
// period make it 167 or 169 hours long rather than shifting the boundary.

export type Period = { start: number; end: number; label: string };

type LocalParts = { year: number; month: number; day: number; weekday: number; hour: number; minute: number; second: number };

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timezone, f);
  }
  return f;
}

function localParts(ms: number, timezone: string): LocalParts {
  const out: Record<string, string> = {};
  for (const part of formatter(timezone).formatToParts(ms)) out[part.type] = part.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    weekday: WEEKDAYS[out.weekday] ?? 0,
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
  };
}

/** Zone offset from UTC at an instant, in ms (local = utc + offset). Whole-second precision. */
function offsetAt(ms: number, timezone: string): number {
  const p = localParts(ms, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** UTC ms of 00:00 local on the given local calendar date (month 1-12; day may overflow). */
function localMidnight(year: number, month: number, day: number, timezone: string): number {
  const guess = Date.UTC(year, month - 1, day);
  const first = guess - offsetAt(guess, timezone);
  const second = guess - offsetAt(first, timezone);
  return second;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function label(year: number, month: number, day: number): string {
  return `${year}-${pad(month)}-${pad(day)}`;
}

/** Normalise a possibly-overflowing local date through UTC arithmetic. */
function normalise(year: number, month: number, day: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function weekAt(nowMs: number, timezone: string): Period {
  const p = localParts(nowMs, timezone);
  const back = (p.weekday + 6) % 7; // Monday = 0
  const s = normalise(p.year, p.month, p.day - back);
  const e = normalise(s.year, s.month, s.day + 7);
  return {
    start: localMidnight(s.year, s.month, s.day, timezone),
    end: localMidnight(e.year, e.month, e.day, timezone),
    label: label(s.year, s.month, s.day),
  };
}

export function monthAt(nowMs: number, timezone: string): Period {
  const p = localParts(nowMs, timezone);
  const e = normalise(p.year, p.month + 1, 1);
  return {
    start: localMidnight(p.year, p.month, 1, timezone),
    end: localMidnight(e.year, e.month, 1, timezone),
    label: label(p.year, p.month, 1),
  };
}

export function isValidTimezone(tz: string): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
