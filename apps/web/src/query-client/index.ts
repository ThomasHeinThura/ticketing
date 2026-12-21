import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { onUnauthorized } from "@taskdesk/libs";
import { getApiUrl } from "@/fetchers/get-api-url";
import {
  HttpError,
  handleUnauthorized,
  isUnauthorizedError,
} from "@/lib/http-error";
import { followAuditInvalidation, historyHooks } from "./audit-invalidation";
import { followWorkItemDetailAuthority } from "./detail-authority";
import { configureNotifyScheduler } from "./notify-scheduler";
import { SETTINGS_HISTORY_KEY } from "./settings-history-key";

configureNotifyScheduler();

const activeSessionRotations = new Set<Promise<unknown>>();

export async function runSessionRotation<T>(fn: () => Promise<T>): Promise<T> {
  const rotation = fn();
  activeSessionRotations.add(rotation);
  try {
    return await rotation;
  } finally {
    activeSessionRotations.delete(rotation);
  }
}

// Many fetchers throw a plain Error for a 401, and mutations have no 401 handling, so every
// 401 path funnels here: one redirect, never from the sign-in page (that would loop).
const signInPath = /^\/(auth\/)?sign-in(\/|$)/;
let signInRedirectStarted = false;
let unauthorizedCheck: Promise<void> | null = null;
let activeQueryClient: QueryClient | null = null;

// A hung rotation request must never suppress real 401 redirects forever, so the wait
// for in-flight rotations is bounded; afterwards the probe decides on its own.
const ROTATION_WAIT_LIMIT_MS = 10_000;

type SessionProbeOutcome =
  | "confirmed_valid"
  | "confirmed_absent"
  | "inconclusive";

const SESSION_PROBE_RETRY_DELAY_MS = 250;

async function probeSessionOutcome(): Promise<SessionProbeOutcome> {
  let response: Response;
  try {
    response = await fetch(getApiUrl("auth/get-session"), {
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout?.(3_000),
    });
  } catch {
    return "inconclusive";
  }
  if (response.status === 401 || response.status === 403)
    return "confirmed_absent";
  if (!response.ok) return "inconclusive";

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return "inconclusive";
  }

  // Strict classification of a 200 probe body: only a recognized null-session
  // answer or a valid session carrying a different identity confirms absence.
  // Any other parseable-but-unexpected shape (a missing or non-object `session`,
  // or a session object without a user id) is inconclusive, so a malformed or
  // partial success body can never eject the user.
  if (data === null) return "confirmed_absent";
  if (typeof data !== "object" || Array.isArray(data)) return "inconclusive";
  const record = data as {
    user?: { id?: unknown } | null;
    session?: { userId?: unknown } | null;
  };
  const user =
    record.user !== null &&
    typeof record.user === "object" &&
    !Array.isArray(record.user)
      ? record.user
      : undefined;
  const usableId = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0;
  const userIdPresent = user !== undefined && Object.hasOwn(user, "id");
  const userId = userIdPresent ? user.id : undefined;
  if (userIdPresent && !usableId(userId)) return "inconclusive";
  if (Object.hasOwn(record, "session") && record.session === null)
    return "confirmed_absent";
  const session = record.session;
  if (session === null || typeof session !== "object" || Array.isArray(session))
    return "inconclusive";

  // A live session only excuses the 401 when it belongs to the person this tab was
  // already serving: MFA and password rotations keep user.id, while a different id
  // means the tab's own session really is gone (or was never this person's).
  // Identity evidence is accepted only when every provided id is a usable non-empty
  // string and the two spellings of the same identity do not disagree.
  const sessionUserIdPresent = Object.hasOwn(session, "userId");
  const sessionUserId = sessionUserIdPresent ? session.userId : undefined;
  if (
    (sessionUserIdPresent && !usableId(sessionUserId)) ||
    (userIdPresent && sessionUserIdPresent && userId !== sessionUserId)
  )
    return "inconclusive";
  const probeUserId = userIdPresent ? userId : sessionUserId;
  // Require a usable identity even in a cold tab so an identity-free payload
  // like `{"session":{}}` triggers the inconclusive retry instead of passing.
  if (!usableId(probeUserId)) return "inconclusive";
  const cachedUserId = activeQueryClient?.getQueryData<{
    user?: { id?: string };
  }>(["agent-auth", "session"])?.user?.id;
  if (!cachedUserId) return "confirmed_valid";
  return probeUserId === cachedUserId ? "confirmed_valid" : "confirmed_absent";
}

function waitForSessionProbeRetry() {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, SESSION_PROBE_RETRY_DELAY_MS);
  });
}

async function checkSessionBeforeRedirect(client: QueryClient | null) {
  try {
    const rotationDeadline = Date.now() + ROTATION_WAIT_LIMIT_MS;
    while (activeSessionRotations.size > 0) {
      const remaining = rotationDeadline - Date.now();
      if (remaining <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...activeSessionRotations]),
          new Promise((resolve) => {
            timer = setTimeout(resolve, remaining);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }

    let outcome = await probeSessionOutcome();
    if (outcome === "inconclusive") {
      await waitForSessionProbeRetry();
      outcome = await probeSessionOutcome();
    }
    if (outcome !== "confirmed_absent") return;

    if (!signInRedirectStarted && !signInPath.test(window.location.pathname)) {
      signInRedirectStarted = true;
      // The session really is gone, so any cached portal identity in this client is stale
      // too; a live rotated session above neither clears nor redirects.
      client?.removeQueries({ queryKey: portalSessionQueryKey });
      handleUnauthorized();
    }
  } finally {
    unauthorizedCheck = null;
  }
}

function redirectToSignIn(client: QueryClient | null = activeQueryClient) {
  if (signInRedirectStarted) return;
  if (signInPath.test(window.location.pathname)) return;
  if (import.meta.env.MODE === "portal") {
    signInRedirectStarted = true;
    handleUnauthorized();
    return;
  }
  if (!unauthorizedCheck)
    unauthorizedCheck = checkSessionBeforeRedirect(client);
}
// The portal keeps its own query-level handling below; only agent routes watch every response.
if (import.meta.env.MODE !== "portal") onUnauthorized(redirectToSignIn);

// TanStack raises these before any fetcher-level message exists; CORS rejections
// from the browser also surface here. Used to limit auto-retry to online tabs and
// to tag the captured event so offline-tab reloads don't drown the queue.
function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes("Failed to fetch") ||
    error.message.includes("NetworkError") ||
    error.message.includes("Load failed") ||
    error.message.includes("CORS")
  );
}

// Cancellation surfaces as AbortError from the fetch signal and from TanStack's
// own query cancellation. Treat both as expected control flow, not a failure.
function isCancellationError(error: Error): boolean {
  return (
    error.name === "AbortError" ||
    error.message.toLowerCase().includes("aborted")
  );
}

// In-module cooldown so an offline tab doesn't log one error per cache
// entry on every retry tick. Network-class only; API errors are not rate-limited.
const NETWORK_REPORT_COOLDOWN_MS = 60_000;
const networkErrorCooldowns = new Map<string, number>();

/**
 * A module switched off answers `feature_disabled` (A-11: Reports, Pages, agile, time tracking).
 * Each screen shows that as its own "off" state, so it is not an error worth logging.
 */
function isFeatureDisabledError(error: Error): boolean {
  return error instanceof HttpError && error.message === "feature_disabled";
}

function captureCacheError(error: unknown, context: "query" | "mutation") {
  if (!(error instanceof Error)) return;
  if (isCancellationError(error)) return;
  if (isFeatureDisabledError(error)) return;

  const isNetwork = isNetworkError(error);
  const area = `${isNetwork ? "network" : "api"}.${context}`;

  if (isNetwork) {
    const dedupeKey = `${context}:${error.message}`;
    const lastSent = networkErrorCooldowns.get(dedupeKey);
    const now = Date.now();
    if (lastSent !== undefined && now - lastSent < NETWORK_REPORT_COOLDOWN_MS) {
      return;
    }
    // shortcut: hard cap with full clear; entries older than the cooldown are
    // useless to keep, and `error.message` can vary across fetchers/CORS
    // failures so the keyspace is unbounded in practice. Ceiling: 50 keys with a full clear.
    // Revisit bounded eviction if >50 distinct errors cause duplicate reports in one cooldown.
    // Clear only to make room for a new key, and before recording, so the cap never drops the
    // key just written nor the other live cooldowns when an existing key is refreshed.
    if (
      networkErrorCooldowns.size >= 50 &&
      !networkErrorCooldowns.has(dedupeKey)
    )
      networkErrorCooldowns.clear();
    networkErrorCooldowns.set(dedupeKey, now);
  }

  // kaneo sent this to Sentry. TaskDesk has no phone-home, so the error stays
  // in the browser console — still visible to whoever is debugging, and going
  // nowhere else. The cooldown above still applies, so an offline tab does not
  // log once per cache entry per retry tick.
  console.error(`[${area}]`, error);
}

/**
 * A refusal (4xx) answers the same on every retry: no access, not found, feature off. Retrying
 * only delays the right empty state (A-04, A-11). A timeout (408) or rate limit (429) may pass.
 */
function isFinalClientError(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

function isOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/**
 * One dropped request (a closed connection, a 5xx) is retried twice with TanStack's backoff
 * (1 s, then 2 s) before a screen shows its error state. A dropped request is retried only while
 * the browser is online, so an offline tab does not keep trying. A 4xx refusal is final.
 */
export function shouldRetryQuery(failureCount: number, error: unknown) {
  if (isUnauthorizedError(error) || isFinalClientError(error)) return false;
  if (isNetworkError(error)) return isOnline() && failureCount < 2;
  return failureCount < 2;
}

/** The portal root's cached session read (`routes/portal/__root.tsx`). */
export const portalSessionQueryKey = ["portal", "session"] as const;
export function createQueryClient() {
  let verifiedPortalUserId: string | undefined;
  const auditWrites = new WeakMap<
    object,
    {
      meta: import("./audit-invalidation").AuditMutationMeta | undefined;
      variables: unknown;
    }
  >();
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onSuccess: (data, query) => {
        const key = query.queryKey;
        if (key.length !== 2 || key[0] !== "portal" || key[1] !== "session")
          return;
        const user =
          data && typeof data === "object" && "user" in data
            ? data.user
            : undefined;
        const hasSession = Boolean(
          data && typeof data === "object" && "session" in data && data.session,
        );
        const userId =
          hasSession &&
          user &&
          typeof user === "object" &&
          "id" in user &&
          typeof user.id === "string"
            ? user.id
            : undefined;
        // Remove and cancel old reads before a different verified identity can use shared keys.
        if (
          verifiedPortalUserId !== undefined &&
          verifiedPortalUserId !== userId
        ) {
          client.removeQueries({
            predicate: ({ queryKey }) =>
              (queryKey[0] === "portal" &&
                !(
                  queryKey.length === 2 &&
                  (queryKey[1] === "session" || queryKey[1] === "auth-methods")
                )) ||
              (queryKey[0] === "terminology-runtime" &&
                queryKey[1] === "customer"),
          });
        }
        verifiedPortalUserId = userId;
      },
      onError: (error, query) => {
        if (isUnauthorizedError(error)) {
          // Portal queries keep their own immediate handling in every mode: the portal build
          // only has portal queries, and tests run them in MODE=test with the same client.
          if (
            import.meta.env.MODE === "portal" ||
            query.queryKey[0] === "portal"
          ) {
            client.removeQueries({ queryKey: portalSessionQueryKey });
            handleUnauthorized();
          } else {
            redirectToSignIn(client);
          }
          return;
        }
        historyHooks.onRefusal?.(client, query, error);
        // A refused History read is the hidden panel, not a failure (403/404 for roles without audit reach).
        if (
          query.queryKey[0] === SETTINGS_HISTORY_KEY &&
          error instanceof HttpError &&
          (error.status === 403 || error.status === 404)
        )
          return;
        captureCacheError(error, "query");
      },
    }),
    mutationCache: new MutationCache({
      onMutate: (variables, mutation) => {
        auditWrites.set(mutation, { meta: mutation.meta, variables });
      },
      onSuccess: (data, _variables, _context, mutation) => {
        const captured = auditWrites.get(mutation);
        if (captured)
          historyHooks.onMutation?.(
            client,
            captured.meta,
            captured.variables,
            data,
          );
      },
      onError: (error) => {
        if (isUnauthorizedError(error)) {
          redirectToSignIn(client);
          return;
        }
        captureCacheError(error, "mutation");
      },
    }),
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        refetchOnMount: false,
        retry: shouldRetryQuery,
      },
      mutations: { retry: false },
    },
  });
  followAuditInvalidation(client);
  followWorkItemDetailAuthority(client);
  return client;
}

const queryClient = createQueryClient();
activeQueryClient = queryClient;

export default queryClient;
