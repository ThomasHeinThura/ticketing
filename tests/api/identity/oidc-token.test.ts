import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateEntraIdToken } from "../../../apps/api/src/identity/oidc-token.js";

const expectation = {
  issuer: "https://login.microsoftonline.com/tenant/v2.0",
  tenantId: "tenant",
  clientId: "client",
  nonce: "expected-nonce",
  nowSeconds: 1_800_000_000,
};

function signedToken(overrides: Record<string, unknown> = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const header = { alg: "RS256", kid: "key-1", typ: "JWT" };
  const claims = {
    iss: expectation.issuer,
    aud: expectation.clientId,
    tid: expectation.tenantId,
    nonce: expectation.nonce,
    exp: expectation.nowSeconds + 300,
    nbf: expectation.nowSeconds - 10,
    ...overrides,
  };
  const first = Buffer.from(JSON.stringify(header)).toString("base64url");
  const second = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const input = `${first}.${second}`;
  const token = `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
  const jwk = publicKey.export({ format: "jwk" });
  return {
    token,
    jwks: { keys: [{ ...jwk, kid: "key-1", use: "sig", alg: "RS256" }] },
  };
}

describe("Entra ID-token validation", () => {
  it("verifies signature and binds issuer, tenant, audience, nonce and time", () => {
    const fixture = signedToken();
    expect(
      validateEntraIdToken(fixture.token, fixture.jwks, expectation),
    ).toMatchObject({ ok: true });
  });

  it.each([
    [{ iss: "https://evil.example" }, "issuer_mismatch"],
    [{ aud: "another-client" }, "audience_mismatch"],
    [{ aud: ["client", "other-api"] }, "audience_mismatch"],
    [{ aud: ["client", "other-api"], azp: "other-api" }, "audience_mismatch"],
    [{ aud: "client", azp: "other-api" }, "audience_mismatch"],
    [{ aud: ["client"], azp: "other-api" }, "audience_mismatch"],
    [{ tid: "another-tenant" }, "tenant_mismatch"],
    [{ nonce: "another-nonce" }, "nonce_mismatch"],
    [{ exp: expectation.nowSeconds - 61 }, "expired"],
    [{ nbf: expectation.nowSeconds + 61 }, "not_yet_valid"],
  ] as const)("refuses invalid claims %#", (claims, reason) => {
    const fixture = signedToken(claims);
    expect(
      validateEntraIdToken(fixture.token, fixture.jwks, expectation),
    ).toEqual({ ok: false, reason });
  });

  it.each([
    [{ aud: ["client", "other-api"], azp: "client" }],
    [{ aud: ["client"] }],
    [{ aud: "client", azp: "client" }],
  ] as const)("accepts a matching authorized party %#", (claims) => {
    const fixture = signedToken(claims);
    expect(
      validateEntraIdToken(fixture.token, fixture.jwks, expectation),
    ).toMatchObject({ ok: true });
  });

  it("refuses a bad signature, unsupported algorithm, and unknown key", () => {
    const valid = signedToken();
    const [header, claims, encodedSignature] = valid.token.split(".");
    const signature = Buffer.from(encodedSignature ?? "", "base64url");
    expect(signature.length).toBe(256);
    const changed = Buffer.from(signature);
    changed[0] = (changed[0] ?? 0) ^ 1;
    expect(changed.equals(signature)).toBe(false);
    const corrupted = `${header}.${claims}.${changed.toString("base64url")}`;
    expect(validateEntraIdToken(corrupted, valid.jwks, expectation)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    const wrongKey = { keys: [] };
    expect(validateEntraIdToken(valid.token, wrongKey, expectation)).toEqual({
      ok: false,
      reason: "unknown_signing_key",
    });
  });

  it("accepts an RSA signing JWK that omits alg (matching live Entra JWKS)", () => {
    const fixture = signedToken();
    const firstKey = fixture.jwks.keys[0];
    if (!firstKey) throw new Error("expected JWK fixture");
    const { alg: _omitted, ...jwkWithoutAlg } = firstKey;
    expect(
      validateEntraIdToken(
        fixture.token,
        { keys: [jwkWithoutAlg] },
        expectation,
      ),
    ).toMatchObject({ ok: true });
  });

  it.each([
    { alg: "RS384", use: "sig" },
    { alg: "PS256", use: "sig" },
    { alg: "HS256", use: "sig" },
    { alg: null, use: "sig" },
    { alg: 123, use: "sig" },
    { alg: "RS256", use: "enc" },
  ] as const)(
    "refuses a matching kid JWK with incompatible alg or use %#",
    (overrides) => {
      const fixture = signedToken();
      const baseKey = fixture.jwks.keys[0];
      if (!baseKey) throw new Error("expected JWK fixture");
      expect(
        validateEntraIdToken(
          fixture.token,
          { keys: [{ ...baseKey, ...overrides }] },
          expectation,
        ),
      ).toEqual({ ok: false, reason: "unknown_signing_key" });
    },
  );

  it("rejects malformed and oversized input without echoing token material", () => {
    expect(validateEntraIdToken("not-a-jwt", {}, expectation)).toEqual({
      ok: false,
      reason: "malformed_token",
    });
    expect(validateEntraIdToken("x".repeat(33_000), {}, expectation)).toEqual({
      ok: false,
      reason: "malformed_token",
    });
  });
});
