import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { sendOtpEmail } from "@taskdesk/email";
import { isEmailOtpSignInDisabledByEnvironment } from "../auth";
import { getEmailProvider } from "../notification-provider/service";
import { loadLocalFactorState } from "./local-factor-service";
import {
  deleteStepUpEmailOtpRow,
  getUserEmailForStepUp,
  lockStepUpEmailOtpRow,
  type StepUpExecutor,
  storeStepUpEmailOtpChallenge,
} from "./repository";
import {
  consumeStepUpEmailOtpSendBudget,
  type StepUpBudgetDecision,
} from "./step-up-limits";

const EMAIL_OTP_PREFIX = "step-up-email-otp:";
const EMAIL_OTP_TTL_MS = 5 * 60_000;

function sha256(value: string | Buffer): Buffer {
  return createHash("sha256").update(value).digest();
}

function hashStepUpOtp(
  challengeId: string,
  userId: string,
  otp: string,
): string {
  return sha256(`${challengeId}:${userId}:${otp}`).toString("hex");
}

export type SendStepUpEmailOtpResult =
  | { ok: true; expiresAt: Date }
  | {
      ok: false;
      status: 403 | 429;
      message: string;
      retryAfterSeconds?: number;
      limit?: number;
    };

/**
 * Issues and emails a single-use 6-digit verification code bound to an active step-up challenge.
 * Available only when no local second factor is enrolled/required and email delivery is enabled.
 */
export async function sendStepUpEmailOtp(input: {
  challengeId: string;
  nonce: string;
  sessionId: string;
  userId: string;
  personId: string;
  clientIp: string | null;
  allowRequiredFactor?: boolean;
}): Promise<SendStepUpEmailOtpResult> {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(input.nonce)) {
    return { ok: false, status: 403, message: "step_up_unavailable" };
  }
  const nonceBytes = Buffer.from(input.nonce, "base64url");
  if (
    nonceBytes.length !== 32 ||
    nonceBytes.toString("base64url") !== input.nonce
  ) {
    return { ok: false, status: 403, message: "step_up_unavailable" };
  }
  if (isEmailOtpSignInDisabledByEnvironment()) {
    return { ok: false, status: 403, message: "email_otp_unavailable" };
  }
  const emailProvider = await getEmailProvider();
  if (!emailProvider?.enabled) {
    return { ok: false, status: 403, message: "email_otp_unavailable" };
  }
  const factor = await loadLocalFactorState(input.userId);
  if (
    factor.enabled ||
    (factor.required && !input.allowRequiredFactor) ||
    factor.personId !== input.personId
  ) {
    return { ok: false, status: 403, message: "email_otp_unavailable" };
  }
  const userRow = await getUserEmailForStepUp(input.userId);
  if (!userRow?.emailVerified || !userRow.email) {
    return { ok: false, status: 403, message: "email_otp_unavailable" };
  }

  const budget: StepUpBudgetDecision = await consumeStepUpEmailOtpSendBudget({
    personId: input.personId,
    sessionId: input.sessionId,
    clientIp: input.clientIp,
  });
  if (!budget.allowed) {
    return {
      ok: false,
      status: 429,
      message: "step_up_rate_limited",
      retryAfterSeconds: budget.retryAfterSeconds,
      limit: budget.limit,
    };
  }

  const otp = randomInt(0, 1_000_000).toString().padStart(6, "0");
  const identifier = `${EMAIL_OTP_PREFIX}${input.challengeId}`;
  const stored = await storeStepUpEmailOtpChallenge({
    challengeId: input.challengeId,
    sessionId: input.sessionId,
    personId: input.personId,
    nonceHash: sha256(nonceBytes),
    identifier,
    valueJson: JSON.stringify({
      challengeId: input.challengeId,
      userId: input.userId,
      otpHash: hashStepUpOtp(input.challengeId, input.userId, otp),
    }),
    ttlMs: EMAIL_OTP_TTL_MS,
  });

  if (!stored) {
    return { ok: false, status: 403, message: "step_up_unavailable" };
  }

  await sendOtpEmail(
    userRow.email,
    "Your TaskDesk security verification code",
    {
      otp,
      locale: userRow.locale ?? "en-US",
    },
  );

  return { ok: true, expiresAt: stored };
}

/**
 * Verifies and consumes a 6-digit email OTP bound to `challengeId` inside a transaction.
 */
export async function consumeStepUpEmailOtp(input: {
  executor: StepUpExecutor;
  challengeId: string;
  userId: string;
  code: string;
}): Promise<boolean> {
  if (!/^\d{6}$/u.test(input.code)) return false;
  const identifier = `${EMAIL_OTP_PREFIX}${input.challengeId}`;
  const row = await lockStepUpEmailOtpRow(input.executor, identifier);
  if (!row || row.expiresAt <= new Date()) return false;
  let parsed: { challengeId?: unknown; userId?: unknown; otpHash?: unknown };
  try {
    parsed = JSON.parse(row.value) as typeof parsed;
  } catch {
    return false;
  }
  if (
    parsed.challengeId !== input.challengeId ||
    parsed.userId !== input.userId ||
    typeof parsed.otpHash !== "string"
  ) {
    return false;
  }
  const expected = Buffer.from(parsed.otpHash, "hex");
  const actual = Buffer.from(
    hashStepUpOtp(input.challengeId, input.userId, input.code),
    "hex",
  );
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return false;
  }
  await deleteStepUpEmailOtpRow(input.executor, row.id);
  return true;
}
