import { describe, expect, it } from "vitest";
import {
  DEFAULT_RATE_LIMIT_SECONDS,
  parseRetryAfterHeaders,
  parseRetryAfterValue,
  resolveRetryAfterSeconds,
} from "./retry-after";

describe("retry-after", () => {
  it("parses X-Retry-After and Retry-After headers and rejects unusable values", () => {
    expect(parseRetryAfterHeaders(new Headers({ "X-Retry-After": "12" }))).toBe(
      12,
    );
    expect(parseRetryAfterHeaders(new Headers({ "Retry-After": " 45 " }))).toBe(
      45,
    );
    expect(
      parseRetryAfterHeaders(
        new Headers({ "X-Retry-After": "12", "Retry-After": "99" }),
      ),
    ).toBe(12);
    expect(
      parseRetryAfterHeaders(new Headers({ "X-Retry-After": "0" })),
    ).toBeNull();
    expect(
      parseRetryAfterHeaders(new Headers({ "X-Retry-After": "-5" })),
    ).toBeNull();
    expect(
      parseRetryAfterHeaders(new Headers({ "X-Retry-After": "abc" })),
    ).toBeNull();
    expect(parseRetryAfterHeaders(new Headers())).toBeNull();
    expect(parseRetryAfterValue(999_999)).toBe(86_400);
  });

  it("prefers header delay and falls back to 60s when missing or unusable", () => {
    expect(resolveRetryAfterSeconds(12, { retryAfterSeconds: 90 })).toBe(12);
    expect(resolveRetryAfterSeconds(null, { retryAfterSeconds: 45 })).toBe(45);
    expect(resolveRetryAfterSeconds(null, { message: "Too many" })).toBe(
      DEFAULT_RATE_LIMIT_SECONDS,
    );
    expect(resolveRetryAfterSeconds(null, { retryAfterSeconds: 0 })).toBe(
      DEFAULT_RATE_LIMIT_SECONDS,
    );
  });
});
