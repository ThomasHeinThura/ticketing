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
  it("MC-12: accepts https:// URLs outside development and strips /api", () => {
    expect(
      validateApiUrl("https://ticket.example.com/api/", {
        NODE_ENV: "production",
      }),
    ).toBe("https://ticket.example.com");
  });

  it("MC-12: refuses http:// and non-HTTPS schemes outside development", () => {
    for (const bad of [
      "http://ticket.example.com",
      "http://localhost:1337",
      "ftp://ticket.example.com",
      "https://user:pass@ticket.example.com",
      "",
      "not-a-url",
    ]) {
      expect(() => validateApiUrl(bad, { NODE_ENV: "production" })).toThrow();
    }
  });

  it("MC-12: allows http:// only when NODE_ENV=development", () => {
    expect(
      validateApiUrl("http://localhost:1337/api", {
        NODE_ENV: "development",
      }),
    ).toBe("http://localhost:1337");
  });
});
