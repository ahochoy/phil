// Cloudflare Access check for the API. Access already guards the hostname at the edge; this re-checks
// the `Cf-Access-Jwt-Assertion` token in the Worker, so a request that reaches the Worker another way
// (a workers.dev URL, a misconfigured policy) is still refused.
//
// The token is an RS256 JWT signed by the team's keys at https://<team>/cdn-cgi/access/certs. The keys
// are cached per isolate: refreshed after KEYS_TTL_MS, or early when a token names an unknown key (a
// rotation), but at most once per REFETCH_COOLDOWN_MS so unknown kids can't make every request refetch.
import type { Env } from "./env";

const HEADER = "Cf-Access-Jwt-Assertion";
const CLOCK_SKEW_S = 60;
const KEYS_TTL_MS = 60 * 60_000;
const REFETCH_COOLDOWN_MS = 60_000;
const MAX_TOKEN_CHARS = 16_384;

type KeySet = { keys: Map<string, CryptoKey>; fetchedAt: number };
const keyCache = new Map<string, KeySet>();

/** Test seam: forget cached keys. */
export function clearAccessKeyCache(): void {
  keyCache.clear();
}

function b64urlBytes(part: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) throw new Error("bad base64url");
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4);
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function b64urlJson(part: string): Record<string, unknown> {
  const value = JSON.parse(new TextDecoder().decode(b64urlBytes(part))) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
  return value as Record<string, unknown>;
}

async function fetchKeys(certsUrl: string): Promise<Map<string, CryptoKey>> {
  const response = await fetch(certsUrl);
  if (!response.ok) throw new Error(`Access certs fetch failed: ${response.status}`);
  const body = (await response.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of body.keys ?? []) {
    if (jwk.kty !== "RSA" || typeof jwk.kid !== "string") continue;
    if (jwk.alg !== undefined && jwk.alg !== "RS256") continue;
    const { kid, ...material } = jwk;
    keys.set(kid, await crypto.subtle.importKey("jwk", material, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]));
  }
  return keys;
}

async function keyFor(teamDomain: string, kid: string): Promise<CryptoKey | null> {
  const certsUrl = `https://${teamDomain}/cdn-cgi/access/certs`;
  const now = Date.now();
  let cached = keyCache.get(teamDomain);
  const stale = !cached || now - cached.fetchedAt > KEYS_TTL_MS;
  const unknownKid = cached !== undefined && !cached.keys.has(kid) && now - cached.fetchedAt > REFETCH_COOLDOWN_MS;
  if (stale || unknownKid) {
    cached = { keys: await fetchKeys(certsUrl), fetchedAt: now };
    keyCache.set(teamDomain, cached);
  }
  return cached?.keys.get(kid) ?? null;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * CSRF and cross-site WebSocket hijacking guard. Access authenticates by cookie, so a page on another
 * site could otherwise make the browser send an authenticated write or open the chat socket. Unsafe
 * methods and WebSocket upgrades must come from this origin: `Origin` equal to the request's own, or
 * `Sec-Fetch-Site: same-origin`. A request with neither is refused.
 */
export function sameOriginAllowed(request: Request): boolean {
  const upgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  if (SAFE_METHODS.has(request.method) && !upgrade) return true;
  if (request.headers.get("Origin") === new URL(request.url).origin) return true;
  return request.headers.get("Sec-Fetch-Site") === "same-origin";
}

/** True when the request carries a valid Access token for this team and application. */
export async function verifyAccess(request: Request, env: Env): Promise<boolean> {
  const teamDomain = env.ACCESS_TEAM_DOMAIN;
  const audience = env.ACCESS_AUD;
  if (!teamDomain || !audience) return false;
  const token = request.headers.get(HEADER);
  if (!token || token.length > MAX_TOKEN_CHARS) return false;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [headerPart, payloadPart, signaturePart] = parts;
    const header = b64urlJson(headerPart);
    if (header.alg !== "RS256" || typeof header.kid !== "string") return false;
    const claims = b64urlJson(payloadPart);

    const key = await keyFor(teamDomain, header.kid);
    if (!key) return false;
    const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlBytes(signaturePart), signed))) return false;

    if (claims.iss !== `https://${teamDomain}`) return false;
    const aud = claims.aud;
    if (!(aud === audience || (Array.isArray(aud) && aud.includes(audience)))) return false;
    const nowS = Date.now() / 1000;
    if (typeof claims.exp !== "number" || nowS > claims.exp + CLOCK_SKEW_S) return false;
    if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || nowS < claims.nbf - CLOCK_SKEW_S)) return false;
    return true;
  } catch {
    // Malformed token, or the certs endpoint failed: either way, not authenticated.
    return false;
  }
}
