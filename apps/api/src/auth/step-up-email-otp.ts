import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { sendOtpEmail } from "@taskdesk/email";
import { eq } from "drizzle-orm";
import { isEmailOtpSignInDisabledByEnvironment } from "../auth";
import db, { schema } from "../database";
import { getEmailProvider } from "../notification-provider/service";
import { loadLocalFactorState } from "./local-factor-service";
import type { StepUpExecutor } from "./repository";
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
  if (factor.enabled || factor.required || factor.personId !== input.personId) {
    return { ok: false, status: 403, message: "email_otp_unavailable" };
  }
  const [userRow] = await db
    .select({
      email: schema.userTable.email,
      emailVerified: schema.userTable.emailVerified,
      locale: schema.userTable.locale,
    })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, input.userId))
    .limit(1);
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
  const stored = await db.transaction(async (tx) => {
    const [challenge] = await tx
      .select({
        id: schema.stepUpConfirmationTable.id,
        sessionId: schema.stepUpConfirmationTable.sessionId,
        personId: schema.stepUpConfirmationTable.personId,
        nonceHash: schema.stepUpConfirmationTable.challengeNonceHash,
        expiresAt: schema.stepUpConfirmationTable.challengeExpiresAt,
        state: schema.stepUpConfirmationTable.state,
      })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.id, input.challengeId))
      .for("update")
      .limit(1);
    if (
      !challenge ||
      challenge.state !== "challenge" ||
      challenge.expiresAt <= new Date() ||
      challenge.sessionId !== input.sessionId ||
      challenge.personId !== input.personId ||
      !timingSafeEqual(challenge.nonceHash, sha256(nonceBytes))
    ) {
      return null;
    }
    const expiresAt = new Date(
      Math.min(Date.now() + EMAIL_OTP_TTL_MS, challenge.expiresAt.getTime()),
    );
    await tx
      .delete(schema.verificationTable)
      .where(eq(schema.verificationTable.identifier, identifier));
    await tx.insert(schema.verificationTable).values({
      identifier,
      value: JSON.stringify({
        challengeId: input.challengeId,
        userId: input.userId,
        otpHash: hashStepUpOtp(input.challengeId, input.userId, otp),
      }),
      expiresAt,
    });
    return expiresAt;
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
  const [row] = await input.executor
    .select()
    .from(schema.verificationTable)
    .where(eq(schema.verificationTable.identifier, identifier))
    .for("update")
    .limit(1);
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
  await input.executor
    .delete(schema.verificationTable)
    .where(eq(schema.verificationTable.id, row.id));
  return true;
}
