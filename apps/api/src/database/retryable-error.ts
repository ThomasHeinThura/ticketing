export function isRetryableTransactionError(error: unknown): boolean {
  let current = error;
  for (
    let depth = 0;
    depth < 5 && current && typeof current === "object";
    depth++
  ) {
    const failure = current as {
      code?: string;
      constraint?: string;
      cause?: unknown;
    };
    if (
      failure.code === "40001" ||
      failure.code === "40P01" ||
      (failure.code === "23505" &&
        failure.constraint === "audit_log_prev_hash_unique")
    )
      return true;
    current = failure.cause;
  }
  return false;
}
