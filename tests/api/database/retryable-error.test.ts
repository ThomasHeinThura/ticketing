import { describe, expect, it } from "vitest";
import { isRetryableTransactionError } from "../../../apps/api/src/database/retryable-error";

describe("retryable transaction errors", () => {
  it("recognizes nested transaction and audit chain conflicts only", () => {
    expect(isRetryableTransactionError({ cause: { code: "40001" } })).toBe(
      true,
    );
    expect(isRetryableTransactionError({ code: "40P01" })).toBe(true);
    expect(
      isRetryableTransactionError({
        cause: { code: "23505", constraint: "audit_log_prev_hash_unique" },
      }),
    ).toBe(true);
    expect(
      isRetryableTransactionError({ code: "23505", constraint: "other" }),
    ).toBe(false);
    expect(isRetryableTransactionError(new Error("audit unavailable"))).toBe(
      false,
    );
  });
});
