export const DEFAULT_RATE_LIMIT_SECONDS = 60;
const MAX_RETRY_AFTER_SECONDS = 86_400;

export function parseRetryAfterValue(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0
      ? Math.min(Math.ceil(value), MAX_RETRY_AFTER_SECONDS)
      : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d{1,6}$/u.test(trimmed)) return null;
  const seconds = Number(trimmed);
  return seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) : null;
}

export function parseRetryAfterHeaders(
  headers: Pick<Headers, "get"> | null | undefined,
): number | null {
  if (!headers) return null;
  return (
    parseRetryAfterValue(headers.get("X-Retry-After")) ??
    parseRetryAfterValue(headers.get("Retry-After"))
  );
}

export function resolveRetryAfterSeconds(
  headerSeconds: number | null,
  error: unknown,
): number {
  if (headerSeconds !== null) return headerSeconds;
  if (error && typeof error === "object" && "retryAfterSeconds" in error) {
    const bodySeconds = parseRetryAfterValue(error.retryAfterSeconds);
    if (bodySeconds !== null) return bodySeconds;
  }
  return DEFAULT_RATE_LIMIT_SECONDS;
}
