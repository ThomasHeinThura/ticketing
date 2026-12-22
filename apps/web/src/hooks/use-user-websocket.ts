import { type Query, useQueryClient } from "@tanstack/react-query";
import { windowId } from "@taskdesk/libs";
import { useEffect, useRef } from "react";
import { getApiUrl, toWebSocketBase } from "@/fetchers/get-api-url";
import { authClient } from "@/lib/auth-client";

export function getUserWsUrl() {
  const wsBase = toWebSocketBase(getApiUrl("ws"));
  return `${wsBase}/user?windowId=${encodeURIComponent(windowId)}`;
}

const WS_PING_INTERVAL_MS = 30_000;
export const USER_WS_MAX_RECONNECT_ATTEMPTS = 8;
const USER_WS_PASSIVE_RECONNECT_INTERVAL_MS = 60_000;
const OPAQUE_CLOSE_SESSION_REFRESH_THRESHOLD = 3;
const CONNECTION_LIMIT_CLOSE_CODE = 1008;
const CONNECTION_LIMIT_REASONS = new Set([
  "connection limit",
  "too many connections",
]);
const SESSION_EXPIRY_CLOSE_REASONS = new Set([
  "session expired",
  "authorization unavailable",
]);

function isConnectionLimitClose(event?: CloseEvent): boolean {
  return (
    event?.code === CONNECTION_LIMIT_CLOSE_CODE &&
    CONNECTION_LIMIT_REASONS.has((event.reason ?? "").toLowerCase())
  );
}

function isSessionExpiryClose(event?: CloseEvent): boolean {
  return SESSION_EXPIRY_CLOSE_REASONS.has((event?.reason ?? "").toLowerCase());
}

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

type SessionCheckOutcome =
  | "confirmed_valid"
  | "confirmed_absent"
  | "inconclusive";

async function checkSessionOutcome(
  expectedUserId: string,
): Promise<SessionCheckOutcome> {
  try {
    const getSession = authClient.getSession as
      | (() => Promise<{
          data?: { user?: { id?: string } } | null;
          error?: { status?: number } | null;
        }>)
      | undefined;
    if (!getSession) return "inconclusive";
    const { data, error } = await getSession();
    if (error) {
      return isTransientSessionError(error)
        ? "inconclusive"
        : "confirmed_absent";
    }
    return data?.user?.id === expectedUserId
      ? "confirmed_valid"
      : "confirmed_absent";
  } catch {
    return "inconclusive";
  }
}
/**
 * The first connection follows the page's own inbox read, so it does not ask it again. It
 * refreshes once a read that realtime marked as changed (`isInvalidated`) or one made before this
 * connection started (served from cache, for example after the shell remounts). A read in flight,
 * or one that has not run, is left to its own request.
 */
function refreshOnFirstConnect(query: Query, connectionStartedAt: number) {
  const { dataUpdatedAt, errorUpdatedAt, fetchStatus, isInvalidated, status } =
    query.state;
  if (fetchStatus === "fetching") return false;
  // A failed read is always flagged invalidated by TanStack Query, so for it only its age counts.
  if (isInvalidated && status !== "error") return true;
  const lastRead = Math.max(dataUpdatedAt, errorUpdatedAt);
  return lastRead > 0 && lastRead < connectionStartedAt;
}

/**
 * Maintains a user-scoped WebSocket connection for receiving user-targeted
 * real-time events (e.g. NOTIFICATION_CREATED). Invalidates TanStack Query
 * caches as needed, so no polling is required.
 */
export function useUserWebSocket() {
  const queryClient = useQueryClient();
  const { data: session } = authClient.useSession();
  const wsRef = useRef<WebSocket | null>(null);
  const retriesRef = useRef(0);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!session?.user?.id) return;

    retriesRef.current = 0;
    const connectionStartedAt = Date.now();
    // Set once a socket has closed: a reconnect refreshes notifications missed while
    // disconnected; the first open refreshes only an inbox served from an old cache.
    let hasDisconnected = false;
    let disposed = false;
    let pausedForRecovery = false;
    let pausedForAuthentication = false;
    let stoppedForConnectionLimit = false;
    let opaqueCloseCount = 0;
    let sessionRefreshAttempted = false;
    let sessionCheckInFlight = false;
    let sessionCheckGeneration = 0;
    let lastSessionCheckOutcome: SessionCheckOutcome | "pending" | null = null;
    const expectedUserId = session.user.id;

    function clearPing() {
      if (pingIntervalRef.current) {
        clearInterval(pingIntervalRef.current);
        pingIntervalRef.current = null;
      }
    }

    function clearReconnectTimeout() {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
    }

    function pauseForAuthentication() {
      pausedForAuthentication = true;
      pausedForRecovery = false;
      clearReconnectTimeout();
    }

    function checkSessionForAuthPause() {
      if (sessionCheckInFlight) return;
      sessionCheckInFlight = true;
      const generation = ++sessionCheckGeneration;
      lastSessionCheckOutcome = "pending";
      void checkSessionOutcome(expectedUserId)
        .then((outcome) => {
          if (generation !== sessionCheckGeneration) return;
          lastSessionCheckOutcome = outcome;
          if (!disposed && outcome === "confirmed_absent")
            pauseForAuthentication();
        })
        .finally(() => {
          if (generation === sessionCheckGeneration)
            sessionCheckInFlight = false;
        });
    }

    function schedulePassiveRetry() {
      clearReconnectTimeout();
      timeoutRef.current = setTimeout(() => {
        if (navigator.onLine === false) {
          schedulePassiveRetry();
          return;
        }
        resumeAfterRecovery();
      }, USER_WS_PASSIVE_RECONNECT_INTERVAL_MS);
    }

    function pauseForRecovery() {
      if (disposed || pausedForAuthentication || stoppedForConnectionLimit)
        return;
      pausedForRecovery = true;
      schedulePassiveRetry();
    }

    function resumeAfterRecovery() {
      if (
        disposed ||
        pausedForAuthentication ||
        stoppedForConnectionLimit ||
        !pausedForRecovery ||
        navigator.onLine === false
      )
        return;
      if (
        lastSessionCheckOutcome === "inconclusive" ||
        lastSessionCheckOutcome === "pending"
      ) {
        sessionRefreshAttempted = false;
        if (lastSessionCheckOutcome === "pending") {
          sessionCheckGeneration += 1;
          sessionCheckInFlight = false;
        }
      }
      pausedForRecovery = false;
      retriesRef.current = 0;
      connect();
    }

    function resumeWhenVisible() {
      if (document.visibilityState === "visible") resumeAfterRecovery();
    }

    function connect() {
      if (
        disposed ||
        pausedForRecovery ||
        pausedForAuthentication ||
        stoppedForConnectionLimit
      )
        return;
      const url = getUserWsUrl();
      const ws = new WebSocket(url);
      wsRef.current = ws;
      let opened = false;

      ws.onopen = () => {
        opened = true;
        retriesRef.current = 0;
        opaqueCloseCount = 0;
        sessionRefreshAttempted = false;
        // Recover persisted notifications missed while this socket was disconnected.
        void queryClient.invalidateQueries({
          queryKey: ["notifications"],
          ...(hasDisconnected
            ? {}
            : {
                predicate: (query: Query) =>
                  refreshOnFirstConnect(query, connectionStartedAt),
              }),
        });
        clearPing();
        pingIntervalRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "ping" }));
          }
        }, WS_PING_INTERVAL_MS);
      };

      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data as string) as {
            type?: string;
          };
          if (message.type === "NOTIFICATION_CREATED") {
            queryClient.invalidateQueries({ queryKey: ["notifications"] });
          }
        } catch {
          // Ignore malformed messages
        }
      };

      ws.onclose = (event) => {
        if (disposed) return;
        clearPing();
        wsRef.current = null;
        hasDisconnected = true;

        // The server's per-person cap is terminal for this tab; reconnecting would
        // amplify one upgrade plus one close per retry while the other tabs stay open.
        if (isConnectionLimitClose(event)) {
          stoppedForConnectionLimit = true;
          clearReconnectTimeout();
          return;
        }
        if (isSessionExpiryClose(event)) {
          checkSessionForAuthPause();
        }
        if (!opened) {
          opaqueCloseCount += 1;
          if (
            opaqueCloseCount >= OPAQUE_CLOSE_SESSION_REFRESH_THRESHOLD &&
            !sessionRefreshAttempted
          ) {
            sessionRefreshAttempted = true;
            checkSessionForAuthPause();
          }
        }
        if (pausedForAuthentication) return;
        if (
          retriesRef.current >= USER_WS_MAX_RECONNECT_ATTEMPTS ||
          navigator.onLine === false
        ) {
          pauseForRecovery();
          return;
        }

        const ceiling = Math.min(30_000, 1_000 * 2 ** retriesRef.current);
        retriesRef.current += 1;
        const delay = Math.floor(ceiling * (0.5 + Math.random() * 0.5));
        timeoutRef.current = setTimeout(connect, delay);
      };
    }

    window.addEventListener("online", resumeAfterRecovery);
    window.addEventListener("focus", resumeAfterRecovery);
    document.addEventListener("visibilitychange", resumeWhenVisible);
    connect();

    return () => {
      disposed = true;
      window.removeEventListener("online", resumeAfterRecovery);
      window.removeEventListener("focus", resumeAfterRecovery);
      document.removeEventListener("visibilitychange", resumeWhenVisible);
      clearPing();
      clearReconnectTimeout();
      wsRef.current?.close();
    };
  }, [session?.user?.id, queryClient]);
}
