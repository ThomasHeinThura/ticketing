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
  const [resendCooldown, setResendCooldown] = useOtpCooldown();
  const [emailChallenge, setEmailChallenge] = useState<{
    challengeId: string;
    nonce: string;
  } | null>(null);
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

  async function sendCode(
    send: () => ReturnType<typeof sendEmailOtpStepUpCode>,
  ) {
    try {
      const sent = await send();
      if (mounted.current) {
        setSecret("");
        setResendCooldown(30);
        setEmailChallenge({
          challengeId: sent.challengeId,
          nonce: sent.nonce,
        });
      }
      return { ok: false } as const;
    } catch (error) {
      if (mounted.current)
        setFailure({
          kind: identityAdminFailureKind(error),
          currentVersion:
            error instanceof IdentityAdminError ? error.currentVersion : null,
          retryAfterSeconds:
            error instanceof IdentityAdminError
              ? error.retryAfterSeconds
              : null,
        });
      return { ok: false } as const;
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function resendCode() {
    if (
      busyRef.current ||
      resendCooldown ||
      !stepUpRequired ||
      effectiveMethod !== "email_otp" ||
      !availableMethods.includes("email_otp") ||
      !emailChallenge
    )
      return;
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    return sendCode(() => resendEmailOtpStepUpCode(emailChallenge));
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
        if (mounted.current)
          setFailure({
            kind: identityAdminFailureKind(error),
            currentVersion:
              error instanceof IdentityAdminError ? error.currentVersion : null,
            retryAfterSeconds:
              error instanceof IdentityAdminError
                ? error.retryAfterSeconds
                : null,
          });
        return { ok: false };
      } finally {
        busyRef.current = false;
        if (mounted.current) setBusy(false);
      }
    }
    if (
      !availableMethods.includes(effectiveMethod) ||
      (effectiveMethod !== "sso_prompt_login" &&
        !(effectiveMethod === "email_otp" && !emailChallenge) &&
        !secret)
    ) {
      setFailure({ kind: "factor_required", currentVersion: null });
      return { ok: false };
    }
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    if (effectiveMethod === "email_otp" && !emailChallenge) {
      return sendCode(() => sendEmailOtpStepUpCode(binding));
    }
    const submitted = secret;
    const activeEmailChallenge = emailChallenge;
    setSecret("");
    setEmailChallenge(null);
    let proved = false;
    try {
      const token = await proveIdentityOperation(binding, {
        method: effectiveMethod,
        secret: submitted,
        ...(activeEmailChallenge
          ? { emailChallenge: activeEmailChallenge }
          : {}),
      });
      proved = true;
      const value = await execute(token);
      return { ok: true, value };
    } catch (error) {
      if (proved && runOptions.writeErrors === "rethrow") throw error;
      if (mounted.current)
        setFailure({
          kind: identityAdminFailureKind(error),
          currentVersion:
            error instanceof IdentityAdminError ? error.currentVersion : null,
          retryAfterSeconds:
            error instanceof IdentityAdminError
              ? error.retryAfterSeconds
              : null,
        });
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
    emailChallengeSent: emailChallenge !== null,
    needsFactorEnrollment:
      options.requireSecondFactor === true &&
      factor.isSuccess &&
      factor.data.enabled !== true,
    canRun:
      !stepUpRequired ||
      (availableMethods.includes(effectiveMethod) &&
        (effectiveMethod === "sso_prompt_login" ||
          (effectiveMethod === "email_otp" && !emailChallenge) ||
          secret.length > 0)),
    clearFailure: () => setFailure(null),
    run,
  };
}

export type StepUpAction = ReturnType<typeof useStepUpAction>;
