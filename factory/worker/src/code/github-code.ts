import type { Env } from "../env";
import { githubRepoApi, NotInstalledError, sanitizeSearchText } from "../tickets/github";
import { failedChecks, prChecks, pullState, type RerunResult, type RerunWhich, rerunChecks } from "./github-prs";

export { NotInstalledError };

export type CodeReader = {
  /** A file's text, or a directory listing (one entry per line, "/" after directories). */
  read(path: string): Promise<string>;
  /** Up to 20 "path: matching line" lines, or matching paths when code search is unavailable. */
  search(query: string): Promise<string>;
  /** A pull request's state, checks and the reasons its failed checks failed (code/github-prs.ts). */
  prChecks(prNumber: number): Promise<string>;
  /** The names of a pull request's failed checks on its head commit. */
  failedChecks(prNumber: number): Promise<string[]>;
  /** Whether a pull request is open, closed or merged, as GitHub says now. */
  prState(prNumber: number): Promise<"open" | "closed" | "merged">;
  /** Reruns a pull request's checks (code/github-prs.ts); throws GithubPermissionError for a missing permission. */
  rerunChecks(prNumber: number, which: RerunWhich): Promise<RerunResult>;
};

export const CODE_CHARS = 8000;
const SEARCH_LIMIT = 20;

type ContentEntry = { name: string; type: string };
type ContentFile = { type: string; encoding?: string; content?: string };

/** Keeps the path inside the repo: no traversal, no absolute or Windows-style paths. Empty is the root. */
function contentsPath(path: string): string {
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) throw new Error("invalid path");
  const segments = path.split("/").filter(Boolean);
  if (segments.some((segment) => segment === ".." || segment === ".")) throw new Error("invalid path");
  return segments.map(encodeURIComponent).join("/");
}

function decodeBase64Text(content: string): string {
  const bytes = Uint8Array.from(atob(content.replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function codeReader(env: Env, repo: string, fetchImpl: typeof fetch = fetch): CodeReader {
  const { api, expectOk } = githubRepoApi(env, repo, fetchImpl);

  async function treeSearch(needle: string): Promise<string> {
    const info = (await (await expectOk(await api(`/repos/${repo}`), "get repo")).json()) as { default_branch: string };
    const tree = (await (await expectOk(await api(`/repos/${repo}/git/trees/${encodeURIComponent(info.default_branch)}?recursive=1`), "get tree")).json()) as {
      tree: Array<{ path: string; type: string }>;
    };
    const lower = needle.toLowerCase();
    const paths = tree.tree
      .filter((entry) => entry.type === "blob" && entry.path.toLowerCase().includes(lower))
      .slice(0, SEARCH_LIMIT)
      .map((entry) => entry.path);
    return paths.length ? paths.join("\n") : "no matches";
  }

  return {
    async read(path) {
      const encoded = contentsPath(path);
      const response = await api(`/repos/${repo}/contents/${encoded}`);
      if (response.status === 404) return `not found: ${path}`;
      const body = (await (await expectOk(response, "read contents")).json()) as ContentEntry[] | ContentFile;

      if (Array.isArray(body)) return body.map((entry) => (entry.type === "dir" ? `${entry.name}/` : entry.name)).join("\n");
      // GitHub sends no inline content for files over 1 MB, and symlinks and submodules are not files.
      if (body.type !== "file" || body.encoding !== "base64" || body.content === undefined) return "file not shown (too large or not a regular file)";

      const text = decodeBase64Text(body.content);
      if (text.includes("\0")) return "binary file, not shown";
      if (text.length <= CODE_CHARS) return text;
      return `${text.slice(0, CODE_CHARS)}\n… truncated (${text.length - CODE_CHARS} more characters)`;
    },

    async search(query) {
      const text = sanitizeSearchText(query);
      if (!text) return "no matches";
      const q = encodeURIComponent(`${text} repo:${repo}`);
      const response = await api(`/search/code?q=${q}&per_page=${SEARCH_LIMIT}`, { headers: { Accept: "application/vnd.github.text-match+json" } });
      // Code search is rate limited (403) and rejects some queries (422); the file tree still answers path searches.
      if (response.status === 403 || response.status === 422) return treeSearch(text);

      const result = (await (await expectOk(response, "search code")).json()) as {
        items: Array<{ path: string; text_matches?: Array<{ fragment?: string }> }>;
      };
      const words = text.toLowerCase().split(" ");
      const lines = result.items.slice(0, SEARCH_LIMIT).map((item) => {
        // The API gives a fragment, not a line number, so show the fragment's line that holds the match.
        const fragmentLines = (item.text_matches?.[0]?.fragment ?? "").split("\n").filter((l) => l.trim());
        const hit = fragmentLines.find((l) => words.some((w) => l.toLowerCase().includes(w))) ?? fragmentLines[0];
        return hit ? `${item.path}: ${hit.trim()}` : item.path;
      });
      return lines.length ? lines.join("\n") : "no matches";
    },

    prChecks: (prNumber) => prChecks(env, repo, prNumber, fetchImpl),
    failedChecks: (prNumber) => failedChecks(env, repo, prNumber, fetchImpl),
    prState: (prNumber) => pullState(env, repo, prNumber, fetchImpl),
    rerunChecks: (prNumber, which) => rerunChecks(env, repo, prNumber, which, fetchImpl),
  };
}
