// Turns factory events into emails, once each, behind the user's switches. `notify` never throws: an
// alert that can't go out must not break the budget check or the run that raised it.
import { claimNotification, finishNotification, getFactorySettings, type NotifyEventKind } from "../db/budget";
import { d1Sql, type SqlDb } from "../db/sql";
import type { Env } from "../env";

export type NotifyEvent =
  | { kind: "budget_threshold"; limit: "week" | "month"; periodLabel: string; limitUsd: number; percent: number; spentUsd: number }
  | { kind: "budget_reached"; limit: "week" | "month"; periodLabel: string; limitUsd: number; spentUsd: number; resetsAt: number; timezone: string }
  | { kind: "needs_you"; runId: string; n: number; itemId: string; title: string; reason: string }
  | { kind: "pr_opened"; runId: string; itemId: string; title: string; prUrl: string }
  | { kind: "build_failed"; runId: string; itemId: string; title: string; outcome: string }
  // An update to the item's ticket gave up (ticket-sync/delivery.ts); sent once per failure episode.
  // `episode` tells episodes of the same row apart: the time its failing try was due, which Retry sync
  // moves on, so a replay of one failure has the same key and a failure after Retry sync a new one.
  | { kind: "ticket_sync_failed"; itemId: string; title: string; ticketKey: string; updateId: string; episode: number; error: string };

export type EmailSender = (m: { to: string; subject: string; text: string }) => Promise<void>;

export type NotifierDeps = {
  db: SqlDb;
  send: EmailSender;
  defaultEmail: string;
  baseUrl: string;
  now(): number;
  sleep(ms: number): Promise<void>;
};

export const FACTORY_URL = "https://factory.philagent.dev";

/** The item's page in the factory, for links in emails and ticket comments. */
export function itemUrl(itemId: string): string {
  return `${FACTORY_URL}/items/${itemId}`;
}

const ATTEMPTS = 3;
// Waits before the second and third attempts.
const BACKOFF_MS = [1000, 4000];

const usd = (n: number) => `$${n.toFixed(2)}`;
const limitName = (l: "week" | "month") => (l === "week" ? "weekly" : "monthly");

// One key per event, so a repeat (a retried run step, a second alarm) is recognised and not sent twice.
export function notificationKey(e: NotifyEvent): string {
  switch (e.kind) {
    case "budget_threshold":
      return `budget:${e.limit}:${e.periodLabel}:${e.limitUsd.toFixed(2)}:${e.percent}`;
    case "budget_reached":
      return `budget:${e.limit}:${e.periodLabel}:${e.limitUsd.toFixed(2)}:reached`;
    case "needs_you":
      return `run:${e.runId}:needs_you:${e.n}`;
    case "pr_opened":
      return `run:${e.runId}:pr_opened`;
    case "build_failed":
      return `run:${e.runId}:failed`;
    case "ticket_sync_failed":
      return `item:${e.itemId}:sync_failed:${e.updateId}:${e.episode}`;
  }
}

const SUBJECT_CHARS = 200;

// A subject is one line: a ticket's title is untrusted, and a line break in it could add headers. Runs
// of whitespace and control characters (line and paragraph separators included) become one space, and
// the subject is cut short.
function subjectLine(subject: string): string {
  const line = subject.replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return line.length > SUBJECT_CHARS ? `${line.slice(0, SUBJECT_CHARS - 1)}…` : line;
}

function compose(e: NotifyEvent, baseUrl: string): { subject: string; text: string } {
  const settings = `${baseUrl}/settings/budget`;
  switch (e.kind) {
    case "budget_threshold":
      return {
        subject: `Phil: ${e.percent}% of the ${limitName(e.limit)} budget used`,
        text: `The factory has used ${usd(e.spentUsd)} of its ${limitName(e.limit)} budget of ${usd(e.limitUsd)} (${e.percent}%).\n\nBudget and settings: ${settings}\n`,
      };
    case "budget_reached": {
      const resets = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: e.timezone }).format(new Date(e.resetsAt));
      return {
        subject: `Phil: ${limitName(e.limit)} budget reached`,
        text: `The factory's ${limitName(e.limit)} budget of ${usd(e.limitUsd)} is reached (${usd(e.spentUsd)} spent). Work that needs the model is paused. It resets ${resets} (${e.timezone}), or you can raise the limit in Settings.\n\nBudget and settings: ${settings}\n`,
      };
    }
    case "needs_you":
      return {
        subject: `Phil needs you: ${e.title}`,
        text: `Phil is waiting on you for "${e.title}".\n\n${e.reason}\n\nOpen it: ${baseUrl}/items/${e.itemId}\n`,
      };
    case "pr_opened":
      return {
        subject: `Phil opened a PR: ${e.title}`,
        text: `Phil opened a pull request for "${e.title}".\n\nPR: ${e.prUrl}\nOpen it: ${baseUrl}/items/${e.itemId}\n`,
      };
    case "build_failed":
      return {
        subject: `Phil's build failed: ${e.title}`,
        text: `The build for "${e.title}" ended without a PR (${e.outcome}).\n\nOpen it: ${baseUrl}/items/${e.itemId}\n`,
      };
    case "ticket_sync_failed":
      return {
        subject: `Phil couldn't update the ticket: ${e.title}`,
        text: `Phil couldn't update ${e.ticketKey} (${e.error}). Later updates carry on; press Retry sync on the item to send this one again.\n\nOpen it: ${baseUrl}/items/${e.itemId}\n`,
      };
  }
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

// Tries the send up to 3 times with a pause between attempts.
async function sendWithRetry(d: NotifierDeps, m: { to: string; subject: string; text: string }): Promise<{ ok: boolean; attempts: number; error: string | null }> {
  let error: string | null = null;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      await d.send(m);
      return { ok: true, attempts: attempt, error: null };
    } catch (err) {
      error = message(err);
      if (attempt < ATTEMPTS) await d.sleep(BACKOFF_MS[attempt - 1]);
    }
  }
  return { ok: false, attempts: ATTEMPTS, error };
}

export async function notify(d: NotifierDeps, e: NotifyEvent): Promise<"sent" | "failed" | "skipped" | "duplicate"> {
  try {
    const { notifications } = await getFactorySettings(d.db, d.defaultEmail);
    const to = notifications.email;
    if (!notifications.enabled || !notifications.events[e.kind as NotifyEventKind] || !to) return "skipped";
    const composed = compose(e, d.baseUrl);
    const subject = subjectLine(composed.subject);
    const text = composed.text;
    const id = await claimNotification(d.db, { key: notificationKey(e), kind: e.kind, subject, now: d.now() });
    if (id === null) return "duplicate";
    const result = await sendWithRetry(d, { to, subject, text });
    await finishNotification(d.db, id, { status: result.ok ? "sent" : "failed", attempts: result.attempts, error: result.error, now: d.now() });
    return result.ok ? "sent" : "failed";
  } catch (err) {
    console.error("notify failed", message(err));
    return "failed";
  }
}

// The Settings screen's "send a test email": no switches, no dedupe, one attempt, logged under a test key.
export async function sendTest(d: NotifierDeps, to: string): Promise<{ ok: boolean; error?: string }> {
  const subject = "Phil: test email";
  const text = `This is a test email from the factory. If you can read it, alerts will reach you.\n\nSettings: ${d.baseUrl}/settings/budget\n`;
  let id: string | null = null;
  try {
    id = await claimNotification(d.db, { key: `test:${crypto.randomUUID()}`, kind: "test", subject, now: d.now() });
  } catch (err) {
    console.error("test email log failed", message(err));
  }
  try {
    await d.send({ to, subject, text });
    if (id) await finishNotification(d.db, id, { status: "sent", attempts: 1, error: null, now: d.now() }).catch(() => {});
    return { ok: true };
  } catch (err) {
    const error = message(err);
    if (id) await finishNotification(d.db, id, { status: "failed", attempts: 1, error, now: d.now() }).catch(() => {});
    return { ok: false, error };
  }
}

export function notifierFor(env: Env): NotifierDeps {
  return {
    db: d1Sql(env.DB),
    send: async (m) => {
      await env.EMAIL.send({ to: m.to, from: { email: env.NOTIFY_FROM, name: "Phil" }, subject: m.subject, text: m.text });
    },
    defaultEmail: env.NOTIFY_DEFAULT_EMAIL ?? "",
    baseUrl: FACTORY_URL,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
