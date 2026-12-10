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
} from "@/fetchers/god-mode/identity-step-up";
import {
  getCurrentFactorStatus,
  type StepUpMethod,
} from "@/fetchers/god-mode/instance-users";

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
  options: { requireSecondFactor?: boolean } = {},
) {
  const [method, setMethodState] = useState<StepUpMethod>("password");
  const [secret, setSecret] = useState("");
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
    queryKey: ["god-mode", "step-up-factor"],
    queryFn: getCurrentFactorStatus,
    staleTime: 15_000,
  });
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
    options: { writeErrors?: "report" | "rethrow" } = {},
  ): Promise<StepUpResult<T>> {
    if (busyRef.current) return { ok: false };
    if (
      !availableMethods.includes(effectiveMethod) ||
      (effectiveMethod !== "sso_prompt_login" && !secret)
    ) {
      setFailure({ kind: "factor_required", currentVersion: null });
      return { ok: false };
    }
    busyRef.current = true;
    setBusy(true);
    setFailure(null);
    const submitted = secret;
    setSecret("");
    let proved = false;
    try {
      const token = await proveIdentityOperation(binding, {
        method: effectiveMethod,
        secret: submitted,
      });
      proved = true;
      const value = await execute(token);
      return { ok: true, value };
    } catch (error) {
      if (proved && options.writeErrors === "rethrow") throw error;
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
    needsFactorEnrollment:
      options.requireSecondFactor === true &&
      factor.isSuccess &&
      factor.data.enabled !== true,
    canRun:
      availableMethods.includes(effectiveMethod) &&
      (effectiveMethod === "sso_prompt_login" || secret.length > 0),
    clearFailure: () => setFailure(null),
    run,
  };
}

export type StepUpAction = ReturnType<typeof useStepUpAction>;
