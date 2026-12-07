// A pull request's CI state for the chat's get_pr_checks tool: the PR, its check runs and commit
// statuses, and for the failed checks GitHub's annotations and the end of the job log. Each part needs
// its own GitHub App permission (Pull requests, Checks, Commit statuses, Actions), so a refusal of one
// part is reported in the text, naming the permission, and the other parts still show. Also the
// rerun_checks change's GitHub calls (rerunChecks), which need Actions and Checks write.
import type { Env } from "../env";
import { ticketSafe } from "../ticket-sync/events";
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
const lacks = (permission: string, access: "read" | "read and write") =>
  `the GitHub App lacks the "${permission}: ${access}" permission. Add it in the app's Permissions & events page, then accept it on the installation.`;
const missing = (permission: string) => `Not shown: ${lacks(permission, "read")}`;

/** GitHub refused a call for want of a GitHub App permission; the message names the permission to add. */
export class GithubPermissionError extends Error {
  name = "GithubPermissionError";
}

function permissionError(permission: string, access: "read" | "read and write"): GithubPermissionError {
  const text = lacks(permission, access);
  return new GithubPermissionError(text[0].toUpperCase() + text.slice(1));
}

// GitHub's message when the app's installation lacks a permission. Any other 401 or 403 (a workflow run too
// old to rerun, say) is not about a permission.
const NOT_ACCESSIBLE = "Resource not accessible by integration";

// The error for a refused call: the permission to add when GitHub says the app lacks one, or else GitHub's
// own message, made safe as other GitHub text shown to people is.
async function refusalError(response: Response, permission: string, access: "read" | "read and write"): Promise<Error> {
  const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
  const message = typeof body?.message === "string" ? body.message : "";
  if (message.includes(NOT_ACCESSIBLE)) return permissionError(permission, access);
  return new Error(`GitHub refused: ${ticketSafe(message || `status ${response.status}`)}`);
}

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

// ---------- Rerunning checks ----------

export type RerunWhich = "failed" | "all";
/** What a rerun did: the checks rerun, the ones GitHub wouldn't rerequest, and the ones still running (left alone). */
export type RerunResult = { rerun: string[]; skipped: string[]; inProgress: string[] };

type PrRef = { number: number };
type WorkflowRun = {
  id: number;
  name: string | null;
  status: string;
  conclusion: string | null;
  event?: string;
  head_branch?: string | null;
  head_sha?: string;
  pull_requests?: PrRef[];
};
type CheckSuite = {
  id: number;
  status: string;
  conclusion: string | null;
  head_sha?: string;
  pull_requests?: PrRef[] | null;
  latest_check_runs_count?: number;
  app: { slug?: string; name?: string } | null;
};

const PR_EVENTS = new Set(["pull_request", "pull_request_target"]);

// The PR, or an error the change row can show.
async function getPull(api: ReturnType<typeof githubRepoApi>, repo: string, prNumber: number): Promise<Pull> {
  const response = await api.api(`/repos/${repo}/pulls/${prNumber}`);
  if (response.status === 404) throw new Error(`No pull request #${prNumber} in ${repo}.`);
  if (refused(response.status)) throw await refusalError(response, "Pull requests", "read");
  return (await (await api.expectOk(response, "get pull request")).json()) as Pull;
}

// Whether a workflow run is this PR's, not just one on the same commit (a push to the branch, say). A run
// GitHub ties to PRs must list this one; a run it ties to none (as for a fork's PR) counts when a
// pull_request event ran it on the PR's head branch.
function prsRun(run: WorkflowRun, pr: Pull): boolean {
  if (run.head_sha !== undefined && run.head_sha !== pr.head.sha) return false;
  if (run.pull_requests?.length) return run.pull_requests.some((p) => p.number === pr.number);
  return run.event !== undefined && PR_EVENTS.has(run.event) && run.head_branch === pr.head.ref;
}

// Whether a check suite is this PR's: on its head commit, and not tied only to other PRs.
function prsSuite(suite: CheckSuite, pr: Pull): boolean {
  if (suite.head_sha !== undefined && suite.head_sha !== pr.head.sha) return false;
  return !suite.pull_requests?.length || suite.pull_requests.some((p) => p.number === pr.number);
}

/** Whether the PR is open, closed or merged, as GitHub says now. */
export async function pullState(env: Env, repo: string, prNumber: number, fetchImpl: typeof fetch = fetch): Promise<"open" | "closed" | "merged"> {
  const pr = await getPull(githubRepoApi(env, repo, fetchImpl), repo, prNumber);
  return pr.merged ? "merged" : pr.state === "open" ? "open" : "closed";
}

/** The names of the PR head's failed check runs, for the rerun row's "from". Empty when Checks can't be read. */
export async function failedChecks(env: Env, repo: string, prNumber: number, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const gh = githubRepoApi(env, repo, fetchImpl);
  const sha = encodeURIComponent((await getPull(gh, repo, prNumber)).head.sha);
  const response = await gh.api(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`);
  if (refused(response.status)) return [];
  const { check_runs: runs } = (await (await gh.expectOk(response, "list check runs")).json()) as { check_runs: CheckRun[] };
  const names = runs.filter((r) => r.status === "completed" && r.conclusion !== null && FAILED.has(r.conclusion)).map((r) => r.name);
  return [...new Set(names)];
}

/**
 * Reruns an open PR's checks on its head commit: its GitHub Actions workflow runs through the Actions API
 * (only the failed jobs of failed runs with `failed`, every completed run with `all`), and other apps'
 * check suites by asking GitHub to rerequest them. Only the PR's own runs and suites (prsRun, prsSuite):
 * a run a push to the branch started is left alone. Nothing still running is touched. A suite GitHub
 * won't rerequest for this app (422) is listed as skipped. A merged or closed PR is refused, and a
 * missing permission throws GithubPermissionError naming it; any other refusal throws GitHub's message.
 */
export async function rerunChecks(env: Env, repo: string, prNumber: number, which: RerunWhich, fetchImpl: typeof fetch = fetch): Promise<RerunResult> {
  const gh = githubRepoApi(env, repo, fetchImpl);
  const { api, expectOk } = gh;
  const pr = await getPull(gh, repo, prNumber);
  if (pr.merged || pr.state !== "open") throw new Error(`PR #${prNumber} is ${pr.merged ? "merged" : "closed"}; there's nothing to rerun.`);
  const sha = encodeURIComponent(pr.head.sha);
  const result: RerunResult = { rerun: [], skipped: [], inProgress: [] };
  const wanted = (status: string, conclusion: string | null) => status === "completed" && (which === "all" || (conclusion !== null && FAILED.has(conclusion)));

  const runsResponse = await api(`/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`);
  if (refused(runsResponse.status)) throw await refusalError(runsResponse, "Actions", "read and write");
  const { workflow_runs: runs } = (await (await expectOk(runsResponse, "list workflow runs")).json()) as { workflow_runs: WorkflowRun[] };
  for (const run of runs) {
    if (!prsRun(run, pr)) continue;
    const name = run.name ?? `workflow run ${run.id}`;
    if (run.status !== "completed") {
      result.inProgress.push(name);
      continue;
    }
    if (!wanted(run.status, run.conclusion)) continue;
    const path = which === "all" ? "rerun" : "rerun-failed-jobs";
    const response = await api(`/repos/${repo}/actions/runs/${run.id}/${path}`, { method: "POST" });
    if (refused(response.status)) throw await refusalError(response, "Actions", "read and write");
    await expectOk(response, "rerun workflow run");
    result.rerun.push(name);
  }

  const suitesResponse = await api(`/repos/${repo}/commits/${sha}/check-suites?per_page=100`);
  if (refused(suitesResponse.status)) throw await refusalError(suitesResponse, "Checks", "read and write");
  const { check_suites: suites } = (await (await expectOk(suitesResponse, "list check suites")).json()) as { check_suites: CheckSuite[] };
  for (const suite of suites) {
    // Actions' suites were rerun above; a suite with no check runs is one an app never ran on this commit.
    if (suite.app?.slug === "github-actions" || suite.latest_check_runs_count === 0 || !prsSuite(suite, pr)) continue;
    const name = suite.app?.name ?? suite.app?.slug ?? `check suite ${suite.id}`;
    if (suite.status !== "completed") {
      result.inProgress.push(name);
      continue;
    }
    if (!wanted(suite.status, suite.conclusion)) continue;
    const response = await api(`/repos/${repo}/check-suites/${suite.id}/rerequest`, { method: "POST" });
    if (refused(response.status)) throw await refusalError(response, "Checks", "read and write");
    if (response.status === 422) {
      result.skipped.push(name);
      continue;
    }
    await expectOk(response, "rerequest check suite");
    result.rerun.push(name);
  }
  return result;
}
