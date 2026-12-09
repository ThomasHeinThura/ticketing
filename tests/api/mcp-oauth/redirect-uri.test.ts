import { describe, expect, it } from "vitest";
import {
  DEFAULT_DCR_ALLOWED_HOSTS,
  isRedirectUriAllowedByHosts,
  normalizeDcrHostPattern,
} from "../../../apps/api/src/mcp-oauth/redirect-uri";

describe("normalizeDcrHostPattern", () => {
  it("accepts exact public DNS hosts, single-label wildcards, and loopback literals", () => {
    expect(normalizeDcrHostPattern("ChatGPT.com")).toBe("chatgpt.com");
    expect(normalizeDcrHostPattern("*.perplexity.ai")).toBe("*.perplexity.ai");
    expect(normalizeDcrHostPattern("localhost")).toBe("localhost");
    expect(normalizeDcrHostPattern("127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeDcrHostPattern("[::1]")).toBe("[::1]");
  });

  it("rejects broad wildcards, non-loopback IPs, paths, ports, and invalid labels", () => {
    for (const bad of [
      "",
      "*",
      "*.com",
      "*.*.example.com",
      "192.168.1.1",
      "https://chatgpt.com",
      "chatgpt.com/callback",
      "chatgpt.com:443",
      "user@chatgpt.com",
      "intranet",
    ]) {
      expect(normalizeDcrHostPattern(bad), bad).toBeNull();
    }
  });
});

describe("isRedirectUriAllowedByHosts", () => {
  it("allows default AI client redirect hosts and loopback, blocking spoofing and unknown hosts", () => {
    expect(
      isRedirectUriAllowedByHosts(
        "https://chatgpt.com/connector_platform_oauth_redirect",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(true);
    expect(
      isRedirectUriAllowedByHosts(
        "https://www.perplexity.ai/oauth/callback",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(true);
    expect(
      isRedirectUriAllowedByHosts(
        "https://www.perplexity.com/rest/connections/oauth_callback",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(true);
    expect(
      isRedirectUriAllowedByHosts(
        "https://app.pplx.ai/oauth/callback",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(true);
    expect(
      isRedirectUriAllowedByHosts(
        "https://global.consent.azure-apim.net/redirect",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(true);
    expect(
      isRedirectUriAllowedByHosts(
        "http://127.0.0.1:43210/callback",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(true);

    // Reject suffix spoofing, non-HTTPS non-loopback, and unlisted domains
    expect(
      isRedirectUriAllowedByHosts(
        "https://evilperplexity.ai/callback",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(false);
    expect(
      isRedirectUriAllowedByHosts(
        "http://chatgpt.com/callback",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(false);
    expect(
      isRedirectUriAllowedByHosts(
        "https://evil.example/callback",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(false);
    expect(
      isRedirectUriAllowedByHosts("https://chatgpt.com/callback", []),
    ).toBe(false);
    expect(
      isRedirectUriAllowedByHosts(
        "https://chatgpt.com/callback\u0000",
        DEFAULT_DCR_ALLOWED_HOSTS,
      ),
    ).toBe(false);
  });
});
