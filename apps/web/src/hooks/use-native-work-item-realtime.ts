import {
  type Query,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import { windowId } from "@taskdesk/libs";
import { useEffect, useRef, useState } from "react";
import { getApiUrl, toWebSocketBase } from "@/fetchers/get-api-url";
import { authClient } from "@/lib/auth-client";
import { HttpError } from "@/lib/http-error";

type NativeFrame = {
  type?: string;
  topic?: string;
  eventId?: string;
  payload?: { key?: string };
};

const MAX_SEEN_EVENTS = 512;
const INVALIDATION_DEBOUNCE_MS = 150;
const INVALIDATION_JITTER_MS = 350;

export type WorkItemRealtimeStatus =
  | "connecting"
  | "available"
  | "unavailable"
  | "idle";

/** The server's close for a person's connection limit (native-work-item-realtime.ts). */
const CONNECTION_LIMIT_CLOSE_CODE = 1008;
const CONNECTION_LIMIT_CLOSE_REASON = "connection limit";
export const NATIVE_WS_MAX_RECONNECT_ATTEMPTS = 8;
const NATIVE_WS_PASSIVE_RECONNECT_INTERVAL_MS = 60_000;
const OPAQUE_CLOSE_SESSION_REFRESH_THRESHOLD = 3;
const SESSION_EXPIRY_CLOSE_REASONS = new Set([
  "session expired",
  "authorization unavailable",
]);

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
 * Whether a reconnect should refresh this work-item query. A request the server
 * refused as invalid, with no data to keep (a 422 for a filter field that is not available, a
 * 400 for a malformed one), is refused the same way again, so refetching it would only put the
 * screen's error state back to loading. Every other query is refreshed to catch changes missed
 * while disconnected, including a denied or missing read (403, 404), which can change.
 */
function refreshOnConnect(query: Query) {
  const { error, data } = query.state;
  return !(
    data === undefined &&
    error instanceof HttpError &&
    (error.status === 400 || error.status === 422)
  );
}

/**
 * A read older than the connecting poll interval (30 s) is refreshed on a first connection even
 * when no earlier connection covered its topic, for example a read made on a screen without
 * realtime.
 */
const FIRST_CONNECT_STALE_AFTER_MS = 30_000;

/**
 * When each topic last lost its last open connection, per query client. Changes to a topic are
 * missed from that moment until a new connection subscribes, so reads made before it may be
 * stale; reads made after it (this visit's own reads, including the route's prefetch) are not.
 */
type TopicCoverage = {
  open: Map<string, number>;
  endedAt: Map<string, number>;
};
const topicCoverageByClient = new WeakMap<QueryClient, TopicCoverage>();

function topicCoverage(queryClient: QueryClient) {
  let coverage = topicCoverageByClient.get(queryClient);
  if (!coverage) {
    coverage = { open: new Map(), endedAt: new Map() };
    topicCoverageByClient.set(queryClient, coverage);
  }
  return coverage;
}

/**
 * The first connection follows the page's own reads, so it does not ask them again. It refreshes
 * once a read that realtime marked as changed while the screen was away (`isInvalidated`), a read
 * made before one of its topics last lost its connection (returning to a project or item, even
 * within seconds), and a read older than 30 s. A read still in flight is left to its own request,
 * and one that has not run is left to the screen.
 */
function refreshOnFirstConnect(query: Query, coverageEndedAt: number) {
  const { dataUpdatedAt, errorUpdatedAt, fetchStatus, isInvalidated, status } =
    query.state;
  if (fetchStatus === "fetching" || !refreshOnConnect(query)) return false;
  // A failed read is always flagged invalidated by TanStack Query, so for it only its age counts.
  if (isInvalidated && status !== "error") return true;
  const lastRead = Math.max(dataUpdatedAt, errorUpdatedAt);
  return (
    lastRead > 0 &&
    (lastRead < coverageEndedAt ||
      Date.now() - lastRead > FIRST_CONNECT_STALE_AFTER_MS)
  );
}

function realtimeUrl() {
  return `${toWebSocketBase(getApiUrl("ws"))}?windowId=${encodeURIComponent(windowId)}`;
}

export function useNativeWorkItemRealtime(topics: readonly string[]) {
  const queryClient = useQueryClient();
  const { data: session } = authClient.useSession();
  const [connection, setConnection] = useState<{
    connectionKey: string;
    status: WorkItemRealtimeStatus;
  }>({ connectionKey: "", status: "connecting" });
  const socketRef = useRef<WebSocket | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const retriesRef = useRef(0);
  const topicKey = topics.join("\u0000");
  const connectionKey = `${session?.user?.id ?? ""}\u0001${topicKey}`;
  const status =
    connection.connectionKey === connectionKey
      ? connection.status
      : "connecting";

  useEffect(() => {
    if (!session?.user?.id || topics.length === 0) {
      if (!session?.user?.id) {
        queryClient.removeQueries({ queryKey: ["my-work"] });
      }
      setConnection({ connectionKey, status: "idle" });
      return;
    }
    const selectedTopics = topicKey.split("\u0000");
    const coverage = topicCoverage(queryClient);
    // The latest moment one of these topics had no open connection before this one.
    const coverageEndedAt = Math.max(
      0,
      ...selectedTopics.map((topic) => coverage.endedAt.get(topic) ?? 0),
    );
    for (const topic of selectedTopics) {
      coverage.open.set(topic, (coverage.open.get(topic) ?? 0) + 1);
    }
    const firstConnectPredicate = (query: Query) =>
      refreshOnFirstConnect(query, coverageEndedAt);
    let hasOutage = false;
    // Set once a socket of this connection has closed: a later open (a reconnect) refreshes what
    // changed while disconnected; the first open refreshes only reads served from an old cache.
    let hasDisconnected = false;
    let isDisposed = false;
    let pausedForRecovery = false;
    let pausedForAuthentication = false;
    let stoppedForConnectionLimit = false;
    let opaqueCloseCount = 0;
    let sessionRefreshAttempted = false;
    let sessionCheckInFlight = false;
    let sessionCheckGeneration = 0;
    let lastSessionCheckOutcome: SessionCheckOutcome | "pending" | null = null;
    const expectedUserId = session.user.id;
    let socket: WebSocket | null = null;
    let invalidationTimer: ReturnType<typeof setTimeout> | null = null;
    const invalidationDelay =
      INVALIDATION_DEBOUNCE_MS +
      Math.floor(Math.random() * INVALIDATION_JITTER_MS);
    const pendingInvalidations = new Map<string, readonly unknown[]>();

    const rereading = new Set<string>();

    function markStale(queryKey: readonly unknown[]) {
      void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
    }

    function scheduleFlush() {
      // Keep a scheduled flush: restarting it would let steady events postpone it forever.
      invalidationTimer ??= setTimeout(flushInvalidations, invalidationDelay);
    }

    function flushInvalidations() {
      invalidationTimer = null;
      for (const [id, queryKey] of pendingInvalidations) {
        // A running reread finishes first: cancelling it under steady events would leave the
        // screen stale. The key stays pending for one trailing pass.
        if (rereading.has(id)) continue;
        pendingInvalidations.delete(id);
        rereading.add(id);
        void queryClient
          .invalidateQueries({ queryKey, refetchType: "active" })
          .finally(() => {
            rereading.delete(id);
            if (!pendingInvalidations.has(id)) return;
            // After cleanup the landed read is marked stale again instead of reread.
            if (isDisposed) markStale(queryKey);
            else scheduleFlush();
          });
      }
    }

    function queueInvalidation(
      sourceSocket: WebSocket,
      queryKey: readonly unknown[],
    ) {
      if (isDisposed || socketRef.current !== sourceSocket) return;
      pendingInvalidations.set(JSON.stringify(queryKey), queryKey);
      scheduleFlush();
    }

    function setStatus(nextStatus: WorkItemRealtimeStatus) {
      setConnection({ connectionKey, status: nextStatus });
    }

    function stopPing() {
      if (pingTimerRef.current) {
        clearInterval(pingTimerRef.current);
        pingTimerRef.current = null;
      }
    }

    function affectedQueryKeys(frame: NativeFrame) {
      const queryKeys: (readonly unknown[])[] = [];
      const projectId = frame.topic?.startsWith("project:")
        ? frame.topic.slice("project:".length)
        : undefined;
      const type = frame.type;
      const listProjectionMayChange =
        type === "work_item.created" ||
        type === "work_item.updated" ||
        type === "work_item.transitioned" ||
        type === "work_item.assigned" ||
        type === "work_item.unassigned" ||
        type === "work_item.escalated" ||
        type === "work_item.unblocked" ||
        type === "work_item.mentioned" ||
        type === "work_item.deleted";
      if (projectId && listProjectionMayChange) {
        queryKeys.push(["work-items", projectId]);
      }
      if (listProjectionMayChange) queryKeys.push(["my-work"]);

      // The server delivers one matching topic per connection. A project topic
      // can therefore be the only frame for an event even when the socket also
      // subscribed to the work-item topic; the authorized key-only envelope is
      // enough to refresh the corresponding item queries.
      const key = frame.payload?.key;
      if (!key) return queryKeys;
      if (
        type === "work_item.updated" ||
        type === "work_item.transitioned" ||
        type === "work_item.assigned" ||
        type === "work_item.unassigned" ||
        type === "work_item.escalated" ||
        type === "work_item.unblocked" ||
        type === "work_item.mentioned" ||
        type === "work_item.deleted"
      ) {
        queryKeys.push(["work-items", "detail", key]);
      }
      if (
        type === "work_item.escalated" ||
        type === "work_item.unblocked" ||
        type === "work_item.mentioned" ||
        type === "work_item.commented" ||
        type === "work_item.deleted"
      ) {
        queryKeys.push(["work-items", "activity", key]);
      }
      if (
        type === "work_item.escalated" ||
        type === "work_item.unblocked" ||
        type === "work_item.mentioned" ||
        type === "work_item.commented" ||
        type === "work_item.deleted"
      ) {
        // Legacy consumers still key by internal task ID, absent from the native hint.
        queryKeys.push(["activities"]);
      }
      return queryKeys;
    }

    function clearReconnectTimeout() {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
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
          if (!isDisposed && outcome === "confirmed_absent")
            pauseForAuthentication();
        })
        .finally(() => {
          if (generation === sessionCheckGeneration)
            sessionCheckInFlight = false;
        });
    }

    function schedulePassiveRetry() {
      clearReconnectTimeout();
      retryTimerRef.current = setTimeout(() => {
        if (navigator.onLine === false) {
          schedulePassiveRetry();
          return;
        }
        resumeAfterRecovery();
      }, NATIVE_WS_PASSIVE_RECONNECT_INTERVAL_MS);
    }

    function pauseForRecovery() {
      if (isDisposed || pausedForAuthentication || stoppedForConnectionLimit)
        return;
      pausedForRecovery = true;
      schedulePassiveRetry();
    }

    function resumeAfterRecovery() {
      if (
        isDisposed ||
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
        isDisposed ||
        pausedForRecovery ||
        pausedForAuthentication ||
        stoppedForConnectionLimit
      )
        return;
      const processedEventInvalidations = new Map<string, Set<string>>();
      const unacknowledgedTopics = new Set(selectedTopics);
      const nextSocket = new WebSocket(realtimeUrl());
      socket = nextSocket;
      socketRef.current = nextSocket;
      let opened = false;
      if (!hasOutage) setStatus("connecting");

      nextSocket.onopen = () => {
        if (isDisposed || socketRef.current !== nextSocket) return;
        opened = true;
        for (const topic of selectedTopics) {
          nextSocket.send(JSON.stringify({ type: "subscribe", topic }));
        }
        stopPing();
        pingTimerRef.current = setInterval(() => {
          if (nextSocket.readyState === WebSocket.OPEN) {
            nextSocket.send(JSON.stringify({ type: "ping" }));
          }
        }, 30_000);
        void queryClient.invalidateQueries({
          queryKey: ["work-items"],
          predicate: hasDisconnected ? refreshOnConnect : firstConnectPredicate,
        });
        void queryClient.invalidateQueries({
          queryKey: ["my-work"],
          predicate: hasDisconnected ? refreshOnConnect : firstConnectPredicate,
        });
      };

      nextSocket.onmessage = (event) => {
        if (isDisposed || socketRef.current !== nextSocket) return;
        let frame: NativeFrame;
        try {
          frame = JSON.parse(String(event.data)) as NativeFrame;
        } catch {
          return;
        }
        if (frame.type === "subscribed") {
          if (frame.topic) unacknowledgedTopics.delete(frame.topic);
          if (unacknowledgedTopics.size === 0) {
            retriesRef.current = 0;
            opaqueCloseCount = 0;
            sessionRefreshAttempted = false;
            hasOutage = false;
            setStatus("available");
            // A read that mounted between the open and the acknowledgement with a stale or
            // invalidated cache is refreshed once; the page's fresh reads are not asked again.
            if (!hasDisconnected) {
              void queryClient.invalidateQueries({
                queryKey: ["work-items"],
                predicate: firstConnectPredicate,
              });
              void queryClient.invalidateQueries({
                queryKey: ["my-work"],
                predicate: firstConnectPredicate,
              });
            }
          }
          return;
        }
        if (frame.type === "subscription_denied") {
          hasOutage = true;
          setStatus("unavailable");
          // The server denies a topic the person cannot reach, for example a direct visit to an
          // unknown or out-of-reach item key whose 404 was just read. On a first connection only
          // reads served from an old or invalidated cache are refreshed; after a reconnect,
          // everything that may have changed while disconnected is.
          void queryClient.invalidateQueries({
            queryKey: ["work-items"],
            predicate: hasDisconnected
              ? refreshOnConnect
              : firstConnectPredicate,
          });
          return;
        }
        if (!frame.eventId) return;
        const processedKeys =
          processedEventInvalidations.get(frame.eventId) ?? new Set<string>();
        const newKeys = affectedQueryKeys(frame).filter((queryKey) => {
          const serializedKey = JSON.stringify(queryKey);
          if (processedKeys.has(serializedKey)) return false;
          processedKeys.add(serializedKey);
          return true;
        });
        if (newKeys.length > 0) {
          processedEventInvalidations.delete(frame.eventId);
          processedEventInvalidations.set(frame.eventId, processedKeys);
          if (processedEventInvalidations.size > MAX_SEEN_EVENTS) {
            const oldest = processedEventInvalidations.keys().next().value;
            if (oldest) processedEventInvalidations.delete(oldest);
          }
          for (const queryKey of newKeys) {
            queueInvalidation(nextSocket, queryKey);
          }
        }
      };

      nextSocket.onerror = () => {
        if (isDisposed || socketRef.current !== nextSocket) return;
        hasOutage = true;
        setStatus("unavailable");
      };
      nextSocket.onclose = (event) => {
        if (socketRef.current !== nextSocket) return;
        stopPing();
        socketRef.current = null;
        if (isDisposed) return;
        hasDisconnected = true;
        hasOutage = true;
        setStatus("unavailable");
        // The per-person connection limit is terminal for this tab, as for the legacy project
        // socket (#751): the server accepts each upgrade and closes it again, so reconnecting
        // would only repeat that while the other tabs stay open. The page keeps polling.
        if (
          event?.code === CONNECTION_LIMIT_CLOSE_CODE &&
          event?.reason === CONNECTION_LIMIT_CLOSE_REASON
        ) {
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
          retriesRef.current >= NATIVE_WS_MAX_RECONNECT_ATTEMPTS ||
          navigator.onLine === false
        ) {
          pauseForRecovery();
          return;
        }
        const ceiling = Math.min(30_000, 1_000 * 2 ** retriesRef.current);
        retriesRef.current += 1;
        const delay = Math.floor(ceiling * (0.5 + Math.random() * 0.5));
        retryTimerRef.current = setTimeout(connect, delay);
      };
    }

    window.addEventListener("online", resumeAfterRecovery);
    window.addEventListener("focus", resumeAfterRecovery);
    document.addEventListener("visibilitychange", resumeWhenVisible);
    connect();
    return () => {
      isDisposed = true;
      window.removeEventListener("online", resumeAfterRecovery);
      window.removeEventListener("focus", resumeAfterRecovery);
      document.removeEventListener("visibilitychange", resumeWhenVisible);
      const disconnectedAt = Date.now();
      for (const topic of selectedTopics) {
        const remaining = (coverage.open.get(topic) ?? 1) - 1;
        if (remaining > 0) {
          coverage.open.set(topic, remaining);
        } else {
          coverage.open.delete(topic);
          coverage.endedAt.set(topic, disconnectedAt);
        }
      }
      stopPing();
      if (invalidationTimer) clearTimeout(invalidationTimer);
      invalidationTimer = null;
      // No final reread: what is still pending is only marked stale.
      for (const queryKey of pendingInvalidations.values()) markStale(queryKey);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      if (socketRef.current === socket) socketRef.current = null;
      socket?.close();
    };
  }, [connectionKey, session?.user?.id, topicKey, queryClient, topics.length]);

  return {
    status,
    isUnavailable: status === "unavailable",
  };
}
