import { describe, expect, it } from "vitest";
import { verifyS256 } from "../../../apps/api/src/mcp-oauth/pkce";
import {
  isAllowedRedirectUri,
  redirectUriMatches,
} from "../../../apps/api/src/mcp-oauth/redirect-uri";
import {
  generateToken,
  hashToken,
} from "../../../apps/api/src/mcp-oauth/tokens";

describe("mcp oauth tokens", () => {
  it("generateToken hashes round-trip and never stores the plaintext", () => {
    const { token, hash } = generateToken("tdo_");
    expect(token.startsWith("tdo_")).toBe(true);
    expect(hash).toBe(hashToken(token));
    expect(hash).not.toContain(token);
    expect(token).not.toContain(hash);
    expect(generateToken("tdr_").token).not.toBe(generateToken("tdr_").token);
  });
});

describe("mcp oauth pkce", () => {
  // RFC 7636 appendix B.
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

  it("verifyS256 accepts the RFC 7636 appendix B vector", () => {
    expect(verifyS256(verifier, challenge)).toBe(true);
  });

  it("verifyS256 rejects a wrong verifier", () => {
    expect(verifyS256(`${verifier.slice(0, -1)}A`, challenge)).toBe(false);
    expect(verifyS256("short", challenge)).toBe(false);
    expect(verifyS256(verifier, "not-a-challenge")).toBe(false);
  });
});

describe("mcp oauth redirect uri", () => {
  it("isAllowedRedirectUri rejects http on a non-loopback host", () => {
    expect(isAllowedRedirectUri("http://example.com/cb")).toBe(false);
    expect(isAllowedRedirectUri("http://127.0.0.1.evil.com/cb")).toBe(false);
    expect(isAllowedRedirectUri("https://example.com/cb")).toBe(true);
  });

  it("isAllowedRedirectUri accepts http://127.0.0.1:53124/cb and http://[::1]:1/cb", () => {
    expect(isAllowedRedirectUri("http://127.0.0.1:53124/cb")).toBe(true);
    expect(isAllowedRedirectUri("http://[::1]:1/cb")).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:8080/callback")).toBe(true);
  });

  it("rejects userinfo, fragments, other schemes and odd characters", () => {
    expect(isAllowedRedirectUri("https://good@evil.example/cb")).toBe(false);
    expect(isAllowedRedirectUri("https://u:p@example.com/cb")).toBe(false);
    expect(isAllowedRedirectUri("https://example.com/cb#frag")).toBe(false);
    expect(isAllowedRedirectUri("javascript:alert(1)")).toBe(false);
    expect(isAllowedRedirectUri("myapp://callback")).toBe(false);
    expect(isAllowedRedirectUri("https://example.com/cb\\..")).toBe(false);
    expect(isAllowedRedirectUri("https://exa mple.com/cb")).toBe(false);
    expect(isAllowedRedirectUri("")).toBe(false);
  });

  it("redirectUriMatches is case and trailing-slash exact", () => {
    const registered = ["https://app.example.com/cb"];
    expect(redirectUriMatches(registered, "https://app.example.com/cb")).toBe(
      true,
    );
    expect(redirectUriMatches(registered, "https://APP.example.com/cb")).toBe(
      false,
    );
    expect(redirectUriMatches(registered, "https://app.example.com/cb/")).toBe(
      false,
    );
    expect(
      redirectUriMatches(registered, "https://app.example.com/cb?x=1"),
    ).toBe(false);
  });
});
