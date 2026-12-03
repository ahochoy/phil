import { beforeEach, describe, expect, test } from "vitest";
import { CODE_CHARS, codeReader, NotInstalledError } from "../../src/code/github-code";
import type { Env } from "../../src/env";
import { clearInstallationTokenCache } from "../../src/tickets/github";

type Call = { method: string; url: URL; headers: Headers };

function pemWrap(der: Uint8Array): string {
  const b64 = btoa(String.fromCharCode(...der));
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

async function fakeEnv(): Promise<Env> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pem = pemWrap(new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer));
  return { GITHUB_APP_ID: "12345", GITHUB_APP_SLUG: "phil-factory", GITHUB_APP_PRIVATE_KEY: { get: async () => pem } } as unknown as Env;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function makeFetch(routes: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const call: Call = { method: request.method, url: new URL(request.url), headers: request.headers };
    calls.push(call);
    const custom = routes(call);
    if (custom) return custom;
    if (call.method === "GET" && call.url.pathname === "/repos/acme/widgets/installation") return json({ id: 77 });
    if (call.method === "POST" && call.url.pathname === "/app/installations/77/access_tokens") {
      return json({ token: "ghs_faketoken", expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201);
    }
    return json({ message: "unexpected" }, 500);
  }) as typeof fetch;
  return { calls, impl };
}

const file = (text: string | Uint8Array) => {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  return { type: "file", encoding: "base64", content: `${btoa(String.fromCharCode(...bytes))}\n` };
};

describe("codeReader", () => {
  beforeEach(() => clearInstallationTokenCache());

  test("reads a file from the contents API", async () => {
    const { calls, impl } = makeFetch((c) => (c.url.pathname === "/repos/acme/widgets/contents/src/a%20b/index.ts" ? json(file("export const x = 1; // é")) : undefined));
    const reader = codeReader(await fakeEnv(), "acme/widgets", impl);
    expect(await reader.read("src/a b/index.ts")).toBe("export const x = 1; // é");
    expect(calls.at(-1)!.headers.get("authorization")).toBe("Bearer ghs_faketoken");
  });

  test("lists a directory, and the repo root for an empty path", async () => {
    const entries = [
      { name: "src", type: "dir" },
      { name: "README.md", type: "file" },
    ];
    const { calls, impl } = makeFetch((c) => (c.url.pathname === "/repos/acme/widgets/contents/" || c.url.pathname === "/repos/acme/widgets/contents/src" ? json(entries) : undefined));
    const reader = codeReader(await fakeEnv(), "acme/widgets", impl);
    expect(await reader.read("src")).toBe("src/\nREADME.md");
    expect(await reader.read("")).toBe("src/\nREADME.md");
    expect(calls.some((c) => c.url.pathname === "/repos/acme/widgets/contents/")).toBe(true);
  });

  test("rejects traversal and binary, truncates large files", async () => {
    const { calls, impl } = makeFetch((c) => {
      if (c.url.pathname.endsWith("/contents/logo.png")) return json(file(new Uint8Array([137, 80, 0, 71])));
      if (c.url.pathname.endsWith("/contents/big.txt")) return json(file("x".repeat(CODE_CHARS + 25)));
      return undefined;
    });
    const reader = codeReader(await fakeEnv(), "acme/widgets", impl);
    for (const bad of ["../secrets", "a/../b", "a/./b", "/etc/passwd", "a\\b", "a\0b", "."]) {
      await expect(reader.read(bad)).rejects.toThrow("invalid path");
    }
    expect(calls).toHaveLength(0);
    expect(await reader.read("logo.png")).toBe("binary file, not shown");
    const big = await reader.read("big.txt");
    expect(big).toBe(`${"x".repeat(CODE_CHARS)}\n… truncated (25 more characters)`);
  });

  test("a missing path says so instead of throwing", async () => {
    const { impl } = makeFetch((c) => (c.url.pathname.endsWith("/contents/nope") ? json({ message: "Not Found" }, 404) : undefined));
    expect(await codeReader(await fakeEnv(), "acme/widgets", impl).read("nope")).toBe("not found: nope");
  });

  test("search asks for text matches, scoped to the repo with qualifiers stripped", async () => {
    const { calls, impl } = makeFetch((c) =>
      c.url.pathname === "/search/code"
        ? json({ items: [{ path: "src/a.ts", text_matches: [{ fragment: "import x\nconst needle = 1;\nexport" }] }, { path: "README.md" }] })
        : undefined,
    );
    const result = await codeReader(await fakeEnv(), "acme/widgets", impl).search("needle user:evil");
    const call = calls.find((c) => c.url.pathname === "/search/code")!;
    expect(call.url.searchParams.get("q")).toBe("needle repo:acme/widgets");
    expect(call.headers.get("accept")).toContain("text-match");
    expect(result).toBe("src/a.ts: const needle = 1;\nREADME.md");
  });

  test("search falls back to the tree on 422", async () => {
    const tree = [
      { path: "src/Needle.ts", type: "blob" },
      { path: "src/needle", type: "tree" },
      { path: "docs/other.md", type: "blob" },
      ...Array.from({ length: 30 }, (_, i) => ({ path: `many/needle-${i}.ts`, type: "blob" })),
    ];
    const { calls, impl } = makeFetch((c) => {
      if (c.url.pathname === "/search/code") return json({ message: "Validation Failed" }, 422);
      if (c.url.pathname === "/repos/acme/widgets") return json({ default_branch: "trunk" });
      if (c.url.pathname === "/repos/acme/widgets/git/trees/trunk") return json({ tree });
      return undefined;
    });
    const lines = (await codeReader(await fakeEnv(), "acme/widgets", impl).search("NEEDLE")).split("\n");
    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe("src/Needle.ts");
    expect(lines).not.toContain("src/needle");
    expect(calls.find((c) => c.url.pathname.endsWith("/git/trees/trunk"))!.url.searchParams.get("recursive")).toBe("1");
  });

  test("not installed throws NotInstalledError", async () => {
    const { impl } = makeFetch((c) => (c.url.pathname.endsWith("/installation") ? json({ message: "Not Found" }, 404) : undefined));
    await expect(codeReader(await fakeEnv(), "acme/widgets", impl).read("src")).rejects.toBeInstanceOf(NotInstalledError);
  });
});
