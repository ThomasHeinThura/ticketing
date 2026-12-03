import { describe, expect, it } from "vitest";
import { normalizeBaseUrl, validateApiUrl } from "./normalize-base-url.js";

describe("normalizeBaseUrl", () => {
  it("strips trailing slashes", () => {
    // Arrange
    const input = "http://localhost:1337/";

    // Act
    const result = normalizeBaseUrl(input);

    // Assert
    expect(result).toBe("http://localhost:1337");
  });

  it("removes /api suffix from path", () => {
    // Arrange
    const input = "http://localhost:1337/api";

    // Act
    const result = normalizeBaseUrl(input);

    // Assert
    expect(result).toBe("http://localhost:1337");
  });
});

describe("validateApiUrl (MC-12)", () => {
  it("MC-12: accepts https:// URLs and local loopback http:// hosts, normalizing /api", () => {
    expect(validateApiUrl("https://ticket.example.com/api/")).toBe(
      "https://ticket.example.com",
    );
    expect(validateApiUrl("http://localhost:1337/api")).toBe(
      "http://localhost:1337",
    );
    expect(validateApiUrl("http://127.0.0.1:1337/")).toBe(
      "http://127.0.0.1:1337",
    );
    expect(validateApiUrl("http://[::1]:1337/")).toBe("http://[::1]:1337");
  });

  it("MC-12: refuses http:// for non-loopback hosts, other schemes, credentials, and malformed URLs", () => {
    for (const bad of [
      "http://ticket.example.com",
      "http://localhost.evil.com:1337",
      "http://192.168.1.10:1337",
      "http://0.0.0.0:1337",
      "http://169.254.169.254/latest",
      "ftp://ticket.example.com",
      "https://user:pass@ticket.example.com",
      "",
      "not-a-url",
    ]) {
      expect(() => validateApiUrl(bad), bad).toThrow();
    }
  });
});
