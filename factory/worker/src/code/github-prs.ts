// A pull request's CI state for the chat's get_pr_checks tool: the PR, its check runs and commit
// statuses, and for the failed checks GitHub's annotations and the end of the job log. Each part needs
// its own GitHub App permission (Pull requests, Checks, Commit statuses, Actions), so a refusal of one
// part is reported in the text, naming the permission, and the other parts still show.
import type { Env } from "../env";
import { githubRepoApi } from "../tickets/github";

/** Failed checks given annotations and a log tail; the rest are listed by name only. */
export const DETAILED_FAILURES = 3;
const LISTED = 30;
const ANNOTATIONS = 10;
const ERROR_LINES = 10;
const TAIL_LINES = 60;
const LOG_CHARS = 2500;

const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure"]);

type CheckRun = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url?: string;
  output?: { title?: string | null; summary?: string | null };
  app?: { slug?: string } | null;
};
type Status = { context: string; state: string; description?: string | null; target_url?: string | null };
type Annotation = { path: string; start_line: number; annotation_level: string; message: string };
type Pull = {
  number: number;
  title: string;
  state: string;
  merged: boolean;
  draft?: boolean;
  mergeable_state?: string;
  html_url: string;
  head: { ref: string; sha: string };
  base: { ref: string };
};

const refused = (status: number) => status === 401 || status === 403;
const missing = (permission: string) =>
  `Not shown: the GitHub App lacks the "${permission}: read" permission. Add it in the app's Permissions & events page, then accept it on the installation.`;

// Log lines start with an ISO timestamp, and carry ANSI colour codes; both are noise to the model.
function cleanLog(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.replace(/\u001b\[[0-9;]*m/g, "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").trimEnd())
    .filter((line) => line.length > 0);
}

/** The lines GitHub marks as errors, then the end of the log, within LOG_CHARS. */
export function logExcerpt(text: string): string {
  const lines = cleanLog(text);
  const errors = lines.filter((l) => l.includes("##[error]")).slice(0, ERROR_LINES);
  // The error lines keep up to a third of the room; the end of the log gets the rest, cut from its start.
  const head = errors.length ? ["Error lines:", ...errors].join("\n").slice(0, Math.floor(LOG_CHARS / 3)) : "";
  const tail = lines.slice(-TAIL_LINES);
  const room = LOG_CHARS - head.length - (head ? 1 : 0);
  let tailText = [`Last ${tail.length} lines:`, ...tail].join("\n");
  if (tailText.length > room) tailText = `Log end:\n… ${tail.join("\n").slice(-(room - 11))}`;
  return head ? `${head}\n${tailText}` : tailText;
}

export async function prChecks(env: Env, repo: string, prNumber: number, fetchImpl: typeof fetch = fetch): Promise<string> {
  const { api, expectOk } = githubRepoApi(env, repo, fetchImpl);

  const prResponse = await api(`/repos/${repo}/pulls/${prNumber}`);
  if (prResponse.status === 404) return `No pull request #${prNumber} in ${repo}.`;
  if (refused(prResponse.status)) return missing("Pull requests");
  const pr = (await (await expectOk(prResponse, "get pull request")).json()) as Pull;

  const state = pr.merged ? "merged" : pr.state === "open" && pr.draft ? "open (draft)" : pr.state;
  const out = [
    `PR #${pr.number}: ${pr.title}`,
    pr.html_url,
    `State: ${state}. Branch ${pr.head.ref} into ${pr.base.ref}, head ${pr.head.sha.slice(0, 7)}.${pr.mergeable_state ? ` Merge state: ${pr.mergeable_state}.` : ""}`,
  ];

  const sha = encodeURIComponent(pr.head.sha);
  const failed: CheckRun[] = [];

  const runsResponse = await api(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
  if (refused(runsResponse.status)) out.push("", "Checks:", missing("Checks"));
  else {
    const { check_runs: runs } = (await (await expectOk(runsResponse, "list check runs")).json()) as { check_runs: CheckRun[] };
    out.push("", runs.length ? "Checks:" : "Checks: none on this commit.");
    // Failed checks are always listed; the others only up to LISTED, so the details below stay in the result.
    let others = 0;
    for (const run of runs) {
      const result = run.status === "completed" ? (run.conclusion ?? "completed") : run.status;
      const isFailed = run.status === "completed" && run.conclusion !== null && FAILED.has(run.conclusion);
      if (isFailed) failed.push(run);
      if (isFailed || ++others <= LISTED) out.push(`- ${run.name}: ${result}`);
    }
    if (others > LISTED) out.push(`- and ${others - LISTED} more that did not fail`);
  }

  const statusResponse = await api(`/repos/${repo}/commits/${sha}/status`);
  if (refused(statusResponse.status)) out.push("", "Commit statuses:", missing("Commit statuses"));
  else {
    const { statuses } = (await (await expectOk(statusResponse, "get commit status")).json()) as { statuses: Status[] };
    if (statuses.length) {
      out.push("", "Commit statuses:");
      for (const s of statuses) out.push(`- ${s.context}: ${s.state}${s.description ? ` (${s.description})` : ""}${s.target_url ? ` ${s.target_url}` : ""}`);
    }
  }

  for (const run of failed.slice(0, DETAILED_FAILURES)) {
    out.push("", `Failed check "${run.name}" (${run.conclusion})${run.html_url ? ` ${run.html_url}` : ""}`);
    if (run.output?.title) out.push(`Summary: ${run.output.title}`);

    const annotationsResponse = await api(`/repos/${repo}/check-runs/${run.id}/annotations?per_page=${ANNOTATIONS}`);
    if (annotationsResponse.ok) {
      const annotations = (await annotationsResponse.json()) as Annotation[];
      if (annotations.length) {
        out.push("Annotations:");
        for (const a of annotations.slice(0, ANNOTATIONS)) out.push(`- ${a.annotation_level} ${a.path}:${a.start_line}: ${a.message.trim()}`);
      }
    }

    // A GitHub Actions check run's id is its job id. The logs endpoint answers with a redirect to a
    // short-lived download URL, which is fetched without the installation token.
    if (run.app?.slug !== "github-actions") continue;
    const logResponse = await api(`/repos/${repo}/actions/jobs/${run.id}/logs`, { redirect: "manual" });
    if (refused(logResponse.status)) {
      out.push(missing("Actions"));
      continue;
    }
    const location = logResponse.status >= 300 && logResponse.status < 400 ? logResponse.headers.get("location") : null;
    const log = location ? await fetchImpl(location) : logResponse;
    if (!log.ok) {
      out.push(`Log: not available (${log.status}).`);
      continue;
    }
    out.push(logExcerpt(await log.text()));
  }
  if (failed.length > DETAILED_FAILURES) out.push("", `${failed.length - DETAILED_FAILURES} more failed checks not shown in detail.`);

  return out.join("\n");
}
