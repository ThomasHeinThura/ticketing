import { authClient } from "@/lib/auth-client";

export type SessionCheckOutcome =
  | "confirmed_valid"
  | "confirmed_absent"
  | "inconclusive";

const SESSION_CHECK_TIMEOUT_MS = 3_000;

function isTransientSessionError(error: { status?: number }): boolean {
  const status = error.status;
  return (
    status === undefined ||
    status === 0 ||
    status === 408 ||
    status === 429 ||
    status >= 500
  );
}

async function readSession(
  expectedUserId: string,
): Promise<SessionCheckOutcome> {
  const getSession = authClient.getSession as
    | ((options?: { fetchOptions?: { signal?: AbortSignal } }) => Promise<{
        data?: { user?: { id?: string } } | null;
        error?: { status?: number } | null;
      }>)
    | undefined;
  if (!getSession) return "inconclusive";
  const { data, error } = await getSession({
    fetchOptions: { signal: AbortSignal.timeout?.(SESSION_CHECK_TIMEOUT_MS) },
  });
  if (error) {
    return isTransientSessionError(error) ? "inconclusive" : "confirmed_absent";
  }
  return data?.user?.id === expectedUserId
    ? "confirmed_valid"
    : "confirmed_absent";
}

/**
 * Is the signed-in session still valid? Bounded: a stalled or failed request is
 * `inconclusive`, so the caller's retry and passive recovery still run. `cancel` (the hook's
 * disposal) settles it early and clears the timer.
 */
export function checkSessionOutcome(
  expectedUserId: string,
  cancel?: AbortSignal,
): Promise<SessionCheckOutcome> {
  return new Promise((resolve) => {
    const onCancel = () => settle("inconclusive");
    const timer = setTimeout(
      () => settle("inconclusive"),
      SESSION_CHECK_TIMEOUT_MS,
    );
    function settle(outcome: SessionCheckOutcome) {
      clearTimeout(timer);
      cancel?.removeEventListener("abort", onCancel);
      resolve(outcome);
    }
    if (cancel?.aborted) return settle("inconclusive");
    cancel?.addEventListener("abort", onCancel, { once: true });
    readSession(expectedUserId).then(settle, () => settle("inconclusive"));
  });
}
