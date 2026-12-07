// What a build run needs from GitHub beyond git itself: whether a branch exists, the repo's default
// branch, opening (and later reading) the pull request, and a revision's comment on it. Plus the PR's
// description.
import type { Env } from "../env";
import type { Plan } from "../judge/judge";
import { githubRepoApi } from "../tickets/github";

export interface PrClient {
  branchExists(repo: string, branch: string): Promise<boolean>;
  openPullRequest(
    repo: string,
    p: { head: string; base: string; title: string; body: string; draft: boolean },
  ): Promise<{ number: number; url: string }>;
  // closedAt: when it closed (or merged), in milliseconds; null while open. headRef: the PR's branch;
  // url: its page. All three optional for fakes.
  getPullRequest(
    repo: string,
    n: number,
  ): Promise<{ state: "open" | "closed"; merged: boolean; closedAt?: number | null; headRef?: string; url?: string }>;
  defaultBranch(repo: string): Promise<string>;
  // A comment on pull request `n` (as on any issue).
  commentOnPullRequest(repo: string, n: number, body: string): Promise<void>;
}

/** The PR client over the GitHub App's installation token for each repo. */
export function githubPrClient(env: Env, fetchImpl: typeof fetch = fetch): PrClient {
  const client = (repo: string) => githubRepoApi(env, repo, fetchImpl);
  return {
    async branchExists(repo, branch) {
      const { api } = client(repo);
      const path = branch.split("/").map(encodeURIComponent).join("/");
      const response = await api(`/repos/${repo}/git/ref/heads/${path}`);
      if (response.status === 404) return false;
      if (!response.ok) throw new Error(`GitHub branch lookup failed: ${response.status}`);
      return true;
    },
    async openPullRequest(repo, p) {
      const { api, expectOk } = client(repo);
      const created = await api(`/repos/${repo}/pulls`, { method: "POST", body: { head: p.head, base: p.base, title: p.title, body: p.body, draft: p.draft } });
      if (created.status === 422 && /A pull request already exists/i.test(await created.clone().text())) {
        // A replay after the response was lost: the PR this run opened for its branch is the one.
        const head = `${repo.split("/")[0]}:${p.head}`;
        const open = (await (
          await expectOk(await api(`/repos/${repo}/pulls?head=${encodeURIComponent(head)}&state=open`), "pull request lookup")
        ).json()) as { number: number; html_url: string }[];
        if (open.length > 0) return { number: open[0].number, url: open[0].html_url };
      }
      const pr = (await (await expectOk(created, "pull request creation")).json()) as { number: number; html_url: string };
      return { number: pr.number, url: pr.html_url };
    },
    async getPullRequest(repo, n) {
      const { api, expectOk } = client(repo);
      const pr = (await (await expectOk(await api(`/repos/${repo}/pulls/${n}`), "pull request lookup")).json()) as {
        state: "open" | "closed";
        merged: boolean;
        closed_at?: string | null;
        head?: { ref?: string };
        html_url?: string;
      };
      const closedAt = pr.closed_at ? Date.parse(pr.closed_at) : NaN;
      return {
        state: pr.state,
        merged: pr.merged === true,
        closedAt: Number.isNaN(closedAt) ? null : closedAt,
        ...(pr.head?.ref ? { headRef: pr.head.ref } : {}),
        ...(pr.html_url ? { url: pr.html_url } : {}),
      };
    },
    async defaultBranch(repo) {
      const { api, expectOk } = client(repo);
      const info = (await (await expectOk(await api(`/repos/${repo}`), "repo lookup")).json()) as { default_branch: string };
      return info.default_branch;
    },
    async commentOnPullRequest(repo, n, body) {
      const { api, expectOk } = client(repo);
      await expectOk(await api(`/repos/${repo}/issues/${n}/comments`, { method: "POST", body: { body } }), "pull request comment");
    },
  };
}

// GitHub's closing keywords and Linear's magic words (close, fix, resolve, complete, in every form) only
// act when a reference follows: `#12`, `owner/repo#12`, a key like `HHA-12`, or a URL. Text that says
// "Fixes #12" would close the ticket on merge, which is phase 3's call, so the keyword becomes the
// non-closing "refs".
const CLOSING_REFERENCE =
  /\b(?:clos(?:e[sd]?|ing)|fix(?:e[sd]|ing)?|resolv(?:e[sd]?|ing)|complet(?:e[sd]?|ing))\b(?=\s*:?\s*(?:(?:[\w.-]+\/[\w.-]+)?#\d+|[A-Za-z][A-Za-z0-9]*-\d+\b|https?:\/\/))/gi;

/**
 * Ticket- or model-written text made safe for GitHub (commit message, PR title, PR body): no closing
 * keyword before a reference, and no @mention that would notify someone.
 */
export function githubSafe(text: string): string {
  return text.replace(CLOSING_REFERENCE, "refs").replace(/@(?=[A-Za-z0-9])/g, "@​");
}

const safe = githubSafe;

export type PrCheck = {
  ran: boolean;
  command: string | null;
  exitCode: number | null;
  // Why it didn't run, when it didn't (e.g. "install failed (exit 1)").
  skipped: string | null;
  // Why the review approved the change although the check failed (model-written); absent or null otherwise.
  accepted?: string | null;
};

/**
 * The pull request's description. It names the ticket as a plain reference (`Ticket: KEY (url)`) and
 * never uses a closing keyword, so merging doesn't move the ticket. Concerns are flagged ⚠️.
 */
export function prBody(input: {
  ticketKey: string;
  ticketUrl: string;
  plan: Plan;
  concerns: string[];
  check: PrCheck;
  rounds: number;
  spentUsd: number;
  strong: boolean;
}): string {
  const { check } = input;
  const command = check.command ? `\`${safe(check.command)}\`` : "The check";
  const checkLine = !check.ran
    ? `⚠️ The check was not run: ${safe(check.skipped ?? "no check command")}.`
    : check.exitCode === 0
      ? `${command} passed.`
      : `⚠️ ${command} failed (exit ${check.exitCode ?? "unknown"}).${check.accepted ? ` Why it's acceptable: ${safe(check.accepted)}` : ""}`;
  const concerns = input.concerns.length > 0 ? input.concerns.map((c) => `- ⚠️ ${safe(c)}`).join("\n") : "None.";
  const rounds = `${input.rounds} ${input.rounds === 1 ? "round" : "rounds"}`;
  return [
    safe(input.plan.task),
    "",
    `Ticket: ${safe(input.ticketKey)} (${safe(input.ticketUrl)})`,
    "",
    "### Acceptance criteria",
    input.plan.acceptanceCriteria.map((c) => `- ${safe(c)}`).join("\n"),
    "",
    "### Check",
    checkLine,
    "",
    "### Concerns",
    concerns,
    "",
    "---",
    `Built by Phil in ${rounds}, $${input.spentUsd.toFixed(2)} spent${input.strong ? ", reviewed on the stronger model" : ""}.`,
    "",
  ].join("\n");
}
