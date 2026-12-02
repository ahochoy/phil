const PHIL_MENTION = /(^|[^\w@.])@phil\b/i;

function stripCode(text: string): string {
  return text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * True when the text @-mentions Phil, or one of the given handles (e.g. the app's bot login).
 * Text inside inline code and fenced code blocks is ignored.
 */
export function isMention(text: string, appHandles: string[]): boolean {
  const visible = stripCode(text);
  if (PHIL_MENTION.test(visible)) return true;
  return appHandles.some((handle) => new RegExp(`(^|[^\\w@.])@${escapeRegex(handle)}(?![\\w-])`, "i").test(visible));
}
