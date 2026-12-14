import { useEffect, useState } from "react";

type EmailChallengeState = {
  challengeId: string;
  nonce: string;
  expiresAtMs: number | null;
};

const MAX_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_RATE_LIMIT_SECONDS = 60;

export function parseExpiresAtMs(expiresAt: unknown): number | null {
  if (typeof expiresAt !== "string" || expiresAt.length === 0) return null;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Derives a local expiry deadline from the server's own `Date` and `expiresAt` so fast or slow
 * client clocks never misjudge remaining lifetime. Returns `null` when server `Date` is missing
 * or invalid so the client does not reject and lets the server decide.
 */
export function resolveEmailChallengeExpiresAtMs(
  expiresAt: unknown,
  serverDate: unknown,
  receivedAtMs = Date.now(),
): number | null {
  const expiresMs = parseExpiresAtMs(expiresAt);
  const serverMs = parseExpiresAtMs(serverDate);
  if (expiresMs === null || serverMs === null) return null;
  return receivedAtMs + (expiresMs - serverMs);
}

export function isEmailChallengeExpired(
  challenge: EmailChallengeState | null,
): boolean {
  return (
    challenge !== null &&
    challenge.expiresAtMs !== null &&
    Date.now() >= challenge.expiresAtMs
  );
}

export function useEmailChallenge(setSecret: (value: string) => void) {
  const [emailChallenge, setEmailChallenge] =
    useState<EmailChallengeState | null>(null);
  useEffect(() => {
    const expiresAtMs = emailChallenge?.expiresAtMs;
    if (expiresAtMs == null) return;
    const remaining = expiresAtMs - Date.now();
    if (remaining <= 0) {
      setEmailChallenge(null);
      setSecret("");
      return;
    }
    const timer = window.setTimeout(
      () => {
        setEmailChallenge(null);
        setSecret("");
      },
      Math.min(remaining, MAX_TIMEOUT_MS),
    );
    return () => window.clearTimeout(timer);
  }, [emailChallenge, setSecret]);

  const activeEmailChallenge = isEmailChallengeExpired(emailChallenge)
    ? null
    : emailChallenge;
  return { emailChallenge, setEmailChallenge, activeEmailChallenge };
}
