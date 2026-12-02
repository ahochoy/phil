// Test helpers for the Access check and outbound fetches. Keys are generated at test time; no network.
import { env } from "cloudflare:workers";
import { vi } from "vitest";

export type AccessKey = { kid: string; privateKey: CryptoKey; jwk: JsonWebKey & { kid: string } };

export const CERTS_URL = `https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`;

export async function accessKey(kid = `kid-${crypto.randomUUID()}`): Promise<AccessKey> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { kid, privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: "RS256", use: "sig" } };
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64json = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));

/** A Cloudflare Access JWT signed with `key`. Claims and header fields can be overridden (undefined removes one). */
export async function accessJwt(
  key: AccessKey,
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const fullHeader = { alg: "RS256", kid: key.kid, typ: "JWT", ...header };
  const fullClaims = {
    aud: [env.ACCESS_AUD],
    iss: `https://${env.ACCESS_TEAM_DOMAIN}`,
    sub: "user-1",
    email: "owner@example.com",
    iat: now,
    nbf: now,
    exp: now + 600,
    ...claims,
  };
  const input = `${b64json(fullHeader)}.${b64json(fullClaims)}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

type Route = (request: Request) => Response | Promise<Response>;

/**
 * Replaces globalThis.fetch: each URL (without query) maps to a handler, and anything else fails the
 * test, so no test reaches the network. Returns the spy and the requests seen.
 */
export type SeenRequest = { url: string; method: string; headers: Headers; body: string };

export function mockFetch(routes: Record<string, Route>) {
  // Bodies are read here, as text: a request made inside the Worker or an agent can't be read from the test's context.
  const seen: SeenRequest[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    seen.push({ url: request.url, method: request.method, headers: new Headers(request.headers), body: new TextDecoder().decode(await request.clone().arrayBuffer()) });
    const url = new URL(request.url);
    const route = routes[`${url.origin}${url.pathname}`];
    if (!route) throw new Error(`unexpected fetch in test: ${url.origin}${url.pathname}`);
    return route(request);
  });
  return { spy, seen };
}

export const jwksRoute = (...keys: AccessKey[]): Route => () => Response.json({ keys: keys.map((k) => k.jwk) });
