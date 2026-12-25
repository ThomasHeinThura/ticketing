import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  IdentityAdminError,
  type IdentityAdminFailureKind,
  identityAdminFailureKind,
} from "@/fetchers/god-mode/identity-admin-error";
import {
  type IdentityOperationBinding,
  proveIdentityOperation,
  resendEmailOtpStepUpCode,
  sendEmailOtpStepUpCode,
} from "@/fetchers/god-mode/identity-step-up";
import {
  getCurrentFactorStatus,
  getScopedFactorStatus,
  type StepUpMethod,
} from "@/fetchers/god-mode/instance-users";
import {
  DEFAULT_RATE_LIMIT_SECONDS,
  isEmailChallengeExpired,
  resolveEmailChallengeExpiresAtMs,
  useEmailChallenge,
} from "@/hooks/use-email-challenge";
import { useOtpCooldown } from "@/hooks/use-otp-cooldown";

export type StepUpFailure = {
  kind: IdentityAdminFailureKind | "factor_required";
  /** The current version a 409 reports; only a number, never configuration. */
  currentVersion: number | null;
  /** Seconds a rate-limited answer asks the caller to wait, when it says so. */
  retryAfterSeconds?: number | null;
};

export type StepUpResult<T> = { ok: true; value: T } | { ok: false };

/**
 * One fresh-verification entry shared by a form: it collects the factor, proves exactly one
 * operation binding, runs the protected write with the resulting single-use token and then drops
 * the secret. The secret lives only in this component state; a failure of any stage clears it.
 */
export function useStepUpAction(
  options: {
    requireSecondFactor?: boolean;
    workspaceId?: string;
    operation?: string;
    forceStepUpRequired?: boolean;
  } = {},
) {
  const [method, setMethodState] = useState<StepUpMethod>("password");
  const [secret, setSecret] = useState("");
  const [resendCooldown, setResendCooldown, getRemainingCooldown] =
    useOtpCooldown();
  const { emailChallenge, setEmailChallenge, activeEmailChallenge } =
    useEmailChallenge(setSecret);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<StepUpFailure | null>(null);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const factor = useQuery({
    queryKey:
      options.workspaceId || options.operation
        ? [
            "god-mode",
            "step-up-factor",
            options.workspaceId ?? null,
            options.operation ?? null,
          ]
        : ["god-mode", "step-up-factor"],
    queryFn: () =>
      options.workspaceId || options.operation
        ? getScopedFactorStatus({
            workspaceId: options.workspaceId,
            operation: options.operation,
          })
        : getCurrentFactorStatus(),
    staleTime: 15_000,
  });
  const stepUpRequired =
    options.requireSecondFactor === true ||
    (options.forceStepUpRequired !== undefined
      ? options.forceStepUpRequired
      : factor.data?.stepUpRequired !== false);
  const availableMethods = (factor.data?.availableMethods ?? []).filter(
    (method) =>
      !options.requireSecondFactor ||
      (factor.data?.enabled && (method === "totp" || method === "backup_code")),
  );
  const defaultMethod: StepUpMethod =
    factor.data?.enabled || factor.data?.required
      ? (availableMethods.find((method) => method === "totp") ??
        availableMethods[0] ??
        "password")
      : (availableMethods[0] ?? "password");
  const [methodTouched, setMethodTouched] = useState(false);
  const effectiveMethod = methodTouched ? method : defaultMethod;

  function setMethod(next: StepUpMethod) {
    setMethodTouched(true);
    setMethodState(next);
    setSecret("");
    setEmailChallenge(null);
  }

  function failureFromError(error: unknown): StepUpFailure {
    return {
      kind: identityAdminFailureKind(error),
      currentVersion:
        error instanceof IdentityAdminError ? error.currentVersion : null,
      retryAfterSeconds:
        error instanceof IdentityAdminError ? error.retryAfterSeconds : null,
    };
  }

  function applyRateLimitCooldown(nextFailure: StepUpFailure) {
    if (nextFailure.kind !== "rate_limited") return;
    setResendCooldown(
      nextFailure.retryAfterSeconds && nextFailure.retryAfterSeconds > 0
        ? nextFailure.retryAfterSeconds
        : DEFAULT_RATE_LIMIT_SECONDS,
    );
  }

  async function sendCode(
    send: () => ReturnType<typeof sendEmailOtpStepUpCode>,
    { isResend }: { isResend: boolean },
  ) {
    try {
      const sent = await send();
      if (mounted.current) {
        setSecret("");
        setResendCooldown(30);
        setEmailChallenge({
          challengeId: sent.challengeId,
          nonce: sent.nonce,
          expiresAtMs: resolveEmailChallengeExpiresAtMs(
            sent.expiresAt,
            sent.serverDate,
          ),
        });
      }
      return { ok: false } as const;
    } catch (error) {
      if (mounted.current) {
        const nextFailure = failureFromError(error);
        applyRateLimitCooldown(nextFailure);
        if (
          !isResend ||
          nextFailure.kind !== "rate_limited" ||
          isEmailChallengeExpired(emailChallenge)
        ) {
          setSecret("");
          setEmailChallenge(null);
        }
        setFailure(nextFailure);
      }
      return { ok: false } as const;
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function resendCode() {
    if (
      busyRef.current ||
      resendCooldown > 0 ||
      getRemainingCooldown() > 0 ||
      !stepUpRequired ||
      effectiveMethod !== "email_otp" ||
      !availableMethods.includes("email_otp") ||
      !emailChallenge
    )
      return;
    if (isEmailChallengeExpired(emailChallenge)) {
      setEmailChallenge(null);
      setSecret("");
      setFailure({ kind: "step_up", currentVersion: null });
      return;
    }
    const { challengeId, nonce } = emailChallenge;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    return sendCode(() => resendEmailOtpStepUpCode({ challengeId, nonce }), {
      isResend: true,
    });
  }
  /**
   * Proves `binding` and runs `execute` with the single-use token. By default every failure,
   * including the protected write's own, becomes `failure`. A screen that has its own, richer
   * handling of the write's refusals (a role's `rank_guard`, say) passes
   * `{ writeErrors: "rethrow" }`: only the verification failures are then reported here, and an
   * error thrown by `execute` propagates to the caller untouched.
   */
  async function run<T>(
    binding: IdentityOperationBinding,
    execute: (token: string) => Promise<T>,
    runOptions: { writeErrors?: "report" | "rethrow" } = {},
  ): Promise<StepUpResult<T>> {
    if (busyRef.current) return { ok: false };
    if (!stepUpRequired) {
      busyRef.current = true;
      setBusy(true);
      setFailure(null);
      try {
        const value = await execute("");
        return { ok: true, value };
      } catch (error) {
        if (runOptions.writeErrors === "rethrow") throw error;
        if (mounted.current) setFailure(failureFromError(error));
        return { ok: false };
      } finally {
        busyRef.current = false;
        if (mounted.current) setBusy(false);
      }
    }
    if (
      effectiveMethod === "email_otp" &&
      emailChallenge &&
      isEmailChallengeExpired(emailChallenge)
    ) {
      setEmailChallenge(null);
      setSecret("");
      setFailure({ kind: "step_up", currentVersion: null });
      return { ok: false };
    }
    if (
      !availableMethods.includes(effectiveMethod) ||
      (effectiveMethod !== "sso_prompt_login" &&
        !(effectiveMethod === "email_otp" && !activeEmailChallenge) &&
        !secret)
    ) {
      setFailure({ kind: "factor_required", currentVersion: null });
      return { ok: false };
    }
    if (effectiveMethod === "email_otp" && !activeEmailChallenge) {
      const remainingCooldown = getRemainingCooldown();
      if (resendCooldown > 0 || remainingCooldown > 0) {
        setFailure((current) =>
          current?.kind === "rate_limited"
            ? current
            : {
                kind: "rate_limited",
                currentVersion: null,
                retryAfterSeconds:
                  remainingCooldown > 0
                    ? remainingCooldown
                    : resendCooldown > 0
                      ? resendCooldown
                      : null,
              },
        );
        return { ok: false };
      }
      busyRef.current = true;
      setBusy(true);
      setFailure(null);
      return sendCode(() => sendEmailOtpStepUpCode(binding), {
        isResend: false,
      });
    }
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    const submitted = secret;
    const submittedChallenge = activeEmailChallenge;
    setSecret("");
    setEmailChallenge(null);
    let proved = false;
    try {
      const token = await proveIdentityOperation(binding, {
        method: effectiveMethod,
        secret: submitted,
        ...(submittedChallenge
          ? {
              emailChallenge: {
                challengeId: submittedChallenge.challengeId,
                nonce: submittedChallenge.nonce,
              },
            }
          : {}),
      });
      proved = true;
      if (!mounted.current) return { ok: false };
      const value = await execute(token);
      return { ok: true, value };
    } catch (error) {
      if (proved && runOptions.writeErrors === "rethrow") throw error;
      if (mounted.current) {
        const nextFailure = failureFromError(error);
        if (effectiveMethod === "email_otp")
          applyRateLimitCooldown(nextFailure);
        setFailure(nextFailure);
      }
      return { ok: false };
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return {
    method: effectiveMethod,
    setMethod,
    secret,
    setSecret,
    busy,
    failure,
    isPending: factor.isPending,
    availableMethods,
    stepUpRequired,
    resendCooldown,
    resendCode,
    emailChallengeSent: activeEmailChallenge !== null,
    needsFactorEnrollment:
      options.requireSecondFactor === true &&
      factor.isSuccess &&
      factor.data.enabled !== true,
    canRun:
      !stepUpRequired ||
      (availableMethods.includes(effectiveMethod) &&
        (effectiveMethod === "sso_prompt_login" ||
          (effectiveMethod === "email_otp" &&
            !activeEmailChallenge &&
            resendCooldown === 0) ||
          ((effectiveMethod !== "email_otp" || activeEmailChallenge !== null) &&
            secret.length > 0))),
    clearFailure: () => setFailure(null),
    run,
  };
}

export type StepUpAction = ReturnType<typeof useStepUpAction>;
