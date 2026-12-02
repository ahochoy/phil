import { SELF, applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { clearAccessKeyCache, verifyAccess } from "../src/access";
import { CERTS_URL, type AccessKey, accessJwt, accessKey, jwksRoute, mockFetch } from "./support/access";

let key: AccessKey;

beforeAll(async () => {
  const { TEST_MIGRATIONS } = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});

beforeEach(async () => {
  clearAccessKeyCache();
  key = await accessKey();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const withJwt = (jwt?: string) =>
  new Request("https://factory.test/api/projects", jwt === undefined ? {} : { headers: { "Cf-Access-Jwt-Assertion": jwt } });

const b64json = (value: unknown) =>
  btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("verifyAccess", () => {
  test("accepts a valid token signed by a key in the team's JWKS", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    expect(await verifyAccess(withJwt(await accessJwt(key)), env)).toBe(true);
  });

  test("a missing header is rejected without fetching the JWKS", async () => {
    const { spy } = mockFetch({ [CERTS_URL]: jwksRoute(key) });
    expect(await verifyAccess(withJwt(), env)).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  test("alg none is rejected", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    const signed = await accessJwt(key);
    const [, payload] = signed.split(".");
    expect(await verifyAccess(withJwt(`${b64json({ alg: "none", kid: key.kid })}.${payload}.`), env)).toBe(false);
  });

  test("a wrong alg is rejected even with a valid RS256 signature", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    expect(await verifyAccess(withJwt(await accessJwt(key, {}, { alg: "HS256" })), env)).toBe(false);
  });

  test("a wrong aud is rejected", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    expect(await verifyAccess(withJwt(await accessJwt(key, { aud: ["someone-else"] })), env)).toBe(false);
  });

  test("aud may be a single string", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    expect(await verifyAccess(withJwt(await accessJwt(key, { aud: env.ACCESS_AUD })), env)).toBe(true);
  });

  test("a wrong issuer is rejected", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    expect(await verifyAccess(withJwt(await accessJwt(key, { iss: "https://evil.cloudflareaccess.com" })), env)).toBe(false);
  });

  test("an expired token is rejected, beyond the 60 s skew", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    const now = Math.floor(Date.now() / 1000);
    expect(await verifyAccess(withJwt(await accessJwt(key, { exp: now - 120 })), env)).toBe(false);
    expect(await verifyAccess(withJwt(await accessJwt(key, { exp: now - 30 })), env)).toBe(true);
    expect(await verifyAccess(withJwt(await accessJwt(key, { exp: undefined })), env)).toBe(false);
  });

  test("a token not yet valid is rejected, beyond the 60 s skew", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    const now = Math.floor(Date.now() / 1000);
    expect(await verifyAccess(withJwt(await accessJwt(key, { nbf: now + 300 })), env)).toBe(false);
    expect(await verifyAccess(withJwt(await accessJwt(key, { nbf: now + 30 })), env)).toBe(true);
  });

  test("a signature from a key outside the JWKS is rejected", async () => {
    const impostor = await accessKey(key.kid);
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    expect(await verifyAccess(withJwt(await accessJwt(impostor)), env)).toBe(false);
  });

  test("a tampered payload is rejected", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    const [header, , signature] = (await accessJwt(key)).split(".");
    const forged = b64json({ aud: [env.ACCESS_AUD], iss: `https://${env.ACCESS_TEAM_DOMAIN}`, exp: 9_999_999_999, email: "evil@example.com" });
    expect(await verifyAccess(withJwt(`${header}.${forged}.${signature}`), env)).toBe(false);
  });

  test("an unknown kid is rejected", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    const stranger = await accessKey();
    expect(await verifyAccess(withJwt(await accessJwt(stranger)), env)).toBe(false);
  });

  test("garbage is rejected", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    for (const jwt of ["", "a.b", "a.b.c", "....", "x".repeat(10)]) {
      expect(await verifyAccess(withJwt(jwt), env)).toBe(false);
    }
  });

  test("the JWKS is cached, and refreshed when an unknown kid appears", async () => {
    const rotated = await accessKey();
    let keys = [key];
    const { spy } = mockFetch({ [CERTS_URL]: () => Response.json({ keys: keys.map((k) => k.jwk) }) });

    expect(await verifyAccess(withJwt(await accessJwt(key)), env)).toBe(true);
    expect(await verifyAccess(withJwt(await accessJwt(key)), env)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);

    // Cloudflare rotates the signing key; the next refresh is allowed once the cooldown has passed.
    keys = [key, rotated];
    const later = Date.now() + 120_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await verifyAccess(withJwt(await accessJwt(rotated, { iat: later / 1000, nbf: Math.floor(later / 1000), exp: Math.floor(later / 1000) + 600 })), env)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test("unknown kids can't make every request refetch the JWKS", async () => {
    const { spy } = mockFetch({ [CERTS_URL]: jwksRoute(key) });
    expect(await verifyAccess(withJwt(await accessJwt(key)), env)).toBe(true);
    for (let i = 0; i < 3; i++) {
      expect(await verifyAccess(withJwt(await accessJwt(await accessKey())), env)).toBe(false);
    }
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("a failing JWKS fetch rejects", async () => {
    mockFetch({ [CERTS_URL]: () => new Response("nope", { status: 500 }) });
    expect(await verifyAccess(withJwt(await accessJwt(key)), env)).toBe(false);
  });

  test("an unconfigured team domain or audience rejects everything", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    const jwt = await accessJwt(key);
    expect(await verifyAccess(withJwt(jwt), { ...env, ACCESS_TEAM_DOMAIN: "" })).toBe(false);
    expect(await verifyAccess(withJwt(jwt), { ...env, ACCESS_AUD: "" })).toBe(false);
  });
});

describe("Access on the Worker's routes", () => {
  test("/api/* without a valid Access JWT is 401", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    for (const path of ["/api/projects", "/api/items/00000000-0000-4000-8000-000000000000", "/api/nope"]) {
      const missing = await SELF.fetch(`https://factory.test${path}`);
      expect(missing.status).toBe(401);
      expect(await missing.json()).toEqual({ error: "unauthorized" });
    }
    const expired = await SELF.fetch("https://factory.test/api/projects", {
      headers: { "Cf-Access-Jwt-Assertion": await accessJwt(key, { exp: Math.floor(Date.now() / 1000) - 3600 }) },
    });
    expect(expired.status).toBe(401);
    const post = await SELF.fetch("https://factory.test/api/projects", { method: "POST", body: "{}" });
    expect(post.status).toBe(401);
  });

  test("/api/* with a valid Access JWT gets through", async () => {
    mockFetch({ [CERTS_URL]: jwksRoute(key) });
    const res = await SELF.fetch("https://factory.test/api/projects", { headers: { "Cf-Access-Jwt-Assertion": await accessJwt(key) } });
    expect(res.status).toBe(200);
  });

  test("unknown paths outside /api and /webhooks are 404", async () => {
    const res = await SELF.fetch("https://factory.test/somewhere");
    expect(res.status).toBe(404);
  });
});
