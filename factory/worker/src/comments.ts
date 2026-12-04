// What Phil says on a ticket. Short, specific, one comment per pass (design: comment style).
import type { Item, NeedsAttention, Path } from "./db/repo";
import type { ChatGoal } from "./judge/schemas";

const PATH_LABELS: Record<Path, string> = {
  quick: "quick path",
  full: "full path",
  high_risk: "high-risk path",
};

function numbered(lines: string[]): string {
  return lines.map((line, i) => `${i + 1}. ${line}`).join("\n");
}

/** A held ticket: the readiness questions, most important first. */
export function questionsComment(questions: string[]): string {
  return `I can't start this yet. I need:\n\n${numbered(questions)}`;
}

/** A ready ticket: the path and a one-line summary of what Phil will build. */
export function queuedComment(path: Path, summary: string): string {
  return `Queued (${PATH_LABELS[path]}): ${summary}`;
}

function bullets(lines: string[], none: string): string {
  return lines.length > 0 ? lines.map((line) => `- ${line}`).join("\n") : `- ${none}`;
}

/** A goal agreed in chat, as the body of the ticket Phil files: the objective, then the three sections. */
export function goalBody(goal: ChatGoal): string {
  return [
    goal.objective,
    "",
    "## Acceptance criteria",
    "",
    bullets(goal.acceptanceCriteria, "None stated."),
    "",
    "## Constraints",
    "",
    bullets(goal.constraints, "None stated."),
    "",
    "## Non-goals",
    "",
    bullets(goal.nonGoals, "None stated."),
  ].join("\n");
}

/**
 * Phil's one comment on an existing ticket that chat matched: what was agreed. `queued` is false when
 * the ticket was already queued, which chat leaves alone, so the comment makes no promise about it.
 */
export function agreedGoalComment(goal: { title: string; body: string }, opts: { queued: boolean }): string {
  const lead = opts.queued
    ? "Agreed in chat with the project owner, and queued for a readiness check:"
    : "Agreed in chat with the project owner:";
  return `${lead}\n\n**${goal.title}**\n\n${goal.body}`;
}

/**
 * The answer to `@phil status`. An item that needs attention (parked, or its last pass ended on
 * check_failed) says how to try again; `@phil` sits in inline code, so it's no mention.
 */
export function statusComment(item: Item, attention: NeedsAttention = null): string {
  if (attention === "pr_closed") return "My pull request for this was closed without merging. To build it again, use Retry on the item's page in Phil.";
  if (attention !== null) return "I couldn't finish checking this. Say `@phil recheck` to try again.";
  switch (item.state) {
    case "triaging":
    case "checking":
      return "I'm checking this ticket now.";
    case "waiting":
      return item.openQuestions.length > 0
        ? `I'm waiting on answers before I can start. I still need:\n\n${numbered(item.openQuestions)}`
        : "I'm waiting on more detail before I can start.";
    case "ready":
      return item.path ? `Queued (${PATH_LABELS[item.path]}). It's ready to build.` : "Queued. It's ready to build.";
    case "dropped":
      return "I'm not tracking this ticket. Add the `phil` label to pick it up again.";
    case "building":
      return "I'm building this now.";
    case "pr_open":
      return "I've opened a pull request for this.";
    case "failed":
      return "My last build of this didn't finish.";
    case "stopped":
      return "I stopped building this.";
    case "merged":
      return "My pull request for this was merged.";
  }
}

/**
 * A pick_up or recheck (on the ticket, or a goal agreed in chat) for an item whose build ended: Phil
 * doesn't start over on its own. Plain text, no markdown, so the chat can show it as it is.
 */
export function retryComment(item: Pick<Item, "state">): string {
  switch (item.state) {
    case "pr_open":
      return "I've already opened a pull request for this. To build it again, close that pull request without merging, then use Retry on the item's page in Phil.";
    case "failed":
      return "My last build of this didn't finish. To build it again, use Retry on the item's page in Phil.";
    case "merged":
      return "My pull request for this was merged, so this ticket is done. For more changes, open a new ticket for Phil.";
    default:
      return "I stopped building this. To build it again, use Retry on the item's page in Phil.";
  }
}

/** The answer to `@phil status` on a ticket Phil has no item for. `@phil` sits in inline code, so it's no mention. */
export function untrackedComment(): string {
  return "I'm not tracking this ticket. Add the `phil` label, or say `@phil pick this up`, and I'll check it's ready to build.";
}

/**
 * The answer to a mention Phil can't act on in phase 1. Every `@phil` sits in inline code, which
 * isMention ignores, so Phil's own comment never reads as a mention of itself.
 */
export function otherComment(): string {
  return [
    "I can't do that here yet. On a ticket, I can:",
    "",
    "- pick it up when you add the `phil` label or mention `@phil`",
    "- check it's ready to build, and ask for anything that's missing",
    "- check it again when you reply, or when you say `@phil recheck`",
    "- tell you where it stands when you say `@phil status`",
  ].join("\n");
}
