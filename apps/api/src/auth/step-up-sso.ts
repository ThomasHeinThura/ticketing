const CLOCK_SKEW_MS = 60_000;
const MAX_AUTH_TIME_AGE_MS = 5 * 60_000;
/** Microsoft Entra ID backdates `iat`/`nbf` by 5 minutes for clock-skew tolerance. */
const ENTRA_IAT_BACKDATE_MS = 5 * 60_000;

export type SsoStepUpTimestampSource = "auth_time" | "iat";
export type SignedStepUpTimestamp = {
  timestamp: Date;
  source: SsoStepUpTimestampSource;
};

/** SSO step-up rules that can be checked without trusting browser supplied claims. */
export function readSignedAuthTime(
  claims: Record<string, unknown>,
): Date | null {
  const value = claims.auth_time;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    return null;
  const time = new Date(value * 1000);
  return Number.isNaN(time.getTime()) ? null : time;
}

/**
 * PA-15 requires a signed, recent interactive authentication for SSO step-up.
 * The one minute skew is applied on both sides of the challenge/callback interval.
 */
export function isFreshSignedAuthTime(input: {
  authTime: Date;
  challengeCreatedAt: Date;
  callbackReceivedAt: Date;
}): boolean {
  const authTime = input.authTime.getTime();
  const created = input.challengeCreatedAt.getTime();
  const callback = input.callbackReceivedAt.getTime();
  return (
    Number.isFinite(authTime) &&
    Number.isFinite(created) &&
    Number.isFinite(callback) &&
    authTime >= created - CLOCK_SKEW_MS &&
    authTime <= callback + CLOCK_SKEW_MS &&
    callback - authTime <= MAX_AUTH_TIME_AGE_MS
  );
}

/**
 * Validates a freshly minted ID-token `iat` for `prompt=select_account` flows where Microsoft
 * Entra ID backdates `iat` by ~5 minutes for clock-skew tolerance.
 */
export function isFreshSignedIssuedAt(input: {
  issuedAt: Date;
  challengeCreatedAt: Date;
  callbackReceivedAt: Date;
}): boolean {
  const issuedAt = input.issuedAt.getTime();
  const created = input.challengeCreatedAt.getTime();
  const callback = input.callbackReceivedAt.getTime();
  const maxSkewedBackdateMs = ENTRA_IAT_BACKDATE_MS + CLOCK_SKEW_MS;
  return (
    Number.isFinite(issuedAt) &&
    Number.isFinite(created) &&
    Number.isFinite(callback) &&
    callback >= created - CLOCK_SKEW_MS &&
    issuedAt >= created - maxSkewedBackdateMs &&
    issuedAt <= callback + CLOCK_SKEW_MS &&
    callback - issuedAt <= maxSkewedBackdateMs
  );
}

/**
 * Parses stored step-up timestamp provenance. Missing legacy values default strictly to
 * `"auth_time"`; any unexpected value fails closed.
 */
export function parseSsoStepUpTimestampSource(
  value: unknown,
): SsoStepUpTimestampSource | null {
  if (value === undefined || value === "auth_time") return "auth_time";
  if (value === "iat") return "iat";
  return null;
}

/** Single shared freshness check across callback, issuance, and consumption. */
export function isFreshSignedStepUpTimestamp(input: {
  timestamp: Date;
  source: SsoStepUpTimestampSource;
  challengeCreatedAt: Date;
  callbackReceivedAt: Date;
}): boolean {
  if (input.source === "auth_time") {
    return isFreshSignedAuthTime({
      authTime: input.timestamp,
      challengeCreatedAt: input.challengeCreatedAt,
      callbackReceivedAt: input.callbackReceivedAt,
    });
  }
  if (input.source === "iat") {
    return isFreshSignedIssuedAt({
      issuedAt: input.timestamp,
      challengeCreatedAt: input.challengeCreatedAt,
      callbackReceivedAt: input.callbackReceivedAt,
    });
  }
  return false;
}

/**
 * Reads a fresh signed timestamp from the ID token: prefers fresh `auth_time`, and falls back
 * to signed `iat` when `prompt=select_account` reuses an active Entra SSO session where
 * `auth_time` is omitted or reflects an earlier sign-in. Malformed or future `auth_time` fails
 * closed instead of falling back.
 */
export function readSignedStepUpTimestamp(
  claims: Record<string, unknown>,
  window: { challengeCreatedAt: Date; callbackReceivedAt: Date },
): SignedStepUpTimestamp | null {
  if (claims.auth_time !== undefined) {
    const authTime = readSignedAuthTime(claims);
    if (
      !authTime ||
      authTime.getTime() > window.callbackReceivedAt.getTime() + CLOCK_SKEW_MS
    ) {
      return null;
    }
    if (isFreshSignedAuthTime({ authTime, ...window })) {
      return { timestamp: authTime, source: "auth_time" };
    }
  }
  const iat = claims.iat;
  if (typeof iat === "number" && Number.isSafeInteger(iat) && iat >= 0) {
    const issuedAt = new Date(iat * 1000);
    if (
      !Number.isNaN(issuedAt.getTime()) &&
      isFreshSignedIssuedAt({ issuedAt, ...window })
    ) {
      return { timestamp: issuedAt, source: "iat" };
    }
  }
  return null;
}

/**
 * No configured provider amr/acr mapping exists yet. A static connection setting
 * cannot certify fresh MFA; callers must use a real local factor when required.
 */
export function hasMappedFreshUpstreamMfa(_claims: Record<string, unknown>) {
  return false;
}
