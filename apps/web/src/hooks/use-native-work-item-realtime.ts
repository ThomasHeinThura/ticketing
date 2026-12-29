import {
  type Query,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import { windowId } from "@taskdesk/libs";
import { useEffect, useRef, useState } from "react";
import { getApiUrl, toWebSocketBase } from "@/fetchers/get-api-url";
import { authClient } from "@/lib/auth-client";
import { checkSessionOutcome } from "@/lib/check-session-outcome";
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
  "connecting" | "available" | "unavailable" | "idle";

/** The server's close for a person's connection limit (native-work-item-realtime.ts). */
const CONNECTION_LIMIT_CLOSE_CODE = 1008;
const CONNECTION_LIMIT_CLOSE_REASONS = new Set([
  "connection limit",
  "too many connections",
]);
export const NATIVE_WS_MAX_RECONNECT_ATTEMPTS = 8;
const NATIVE_WS_PASSIVE_RECONNECT_INTERVAL_MS = 60_000;
const SESSION_EXPIRY_CLOSE_REASONS = new Set([
  "session expired",
  "authorization unavailable",
]);

function isSessionExpiryClose(event?: CloseEvent): boolean {
  return SESSION_EXPIRY_CLOSE_REASONS.has((event?.reason ?? "").toLowerCase());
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

let realtimeOrder = 0;
export function nextRealtimeOrder() {
  return ++realtimeOrder;
}

// Wider than the server's 1 s window to tolerate moderate delivery jitter.
const CLIENT_FRAME_WINDOW_MS = 1_150;
const CLIENT_MAX_FRAMES_PER_WINDOW = 18;
// A wall-clock step must not empty or stall the frame window.
const monotonicNow = () =>
  typeof performance !== "undefined" ? performance.now() : Date.now();

export function useNativeWorkItemRealtime(topics: readonly string[]) {
  const queryClient = useQueryClient();
  const { data: session } = authClient.useSession();
  const [connection, setConnection] = useState<{
    connectionKey: string;
    status: WorkItemRealtimeStatus;
    /** When the server acknowledged each topic on the current socket. */
    subscribedOrder: ReadonlyMap<string, number>;
  }>({ connectionKey: "", status: "connecting", subscribedOrder: new Map() });
  const socketRef = useRef<WebSocket | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const retriesRef = useRef(0);
  const userId = session?.user?.id;
  const topicKey = topics.join("\u0000");
  const connectionKey = `${userId ?? ""}\u0001${topicKey}`;
  const hasSocket = Boolean(userId) && topics.length > 0;
  // With no socket wanted, every topic change records "idle" again.
  const idleKey = hasSocket ? "" : connectionKey;
  const topicKeyRef = useRef(topicKey);
  // Set by the live connection: brings its subscriptions in line with the latest topics.
  const syncTopicsRef = useRef<(() => void) | null>(null);
  const status =
    connection.connectionKey === connectionKey
      ? connection.status
      : "connecting";

  // Declared before the connection effect, which reads the topics from the ref.
  useEffect(() => {
    topicKeyRef.current = topicKey;
    syncTopicsRef.current?.();
  }, [topicKey]);

  useEffect(() => {
    if (!userId || idleKey) {
      if (!userId) {
        queryClient.removeQueries({ queryKey: ["my-work"] });
      }
      setConnection({
        connectionKey: idleKey,
        status: "idle",
        subscribedOrder: new Map(),
      });
      return;
    }
    const coverage = topicCoverage(queryClient);
    const selectedTopics = new Set<string>();
    const ackedOrder = new Map<string, number>();
    const sentTopics = new Set<string>();
    // Subscriptions to ask for again after a refusal; the server may still hold them.
    const retryTopics = new Set<string>();
    let sentFrameTimes: number[] = [];
    let topicFlushTimer: ReturnType<typeof setTimeout> | null = null;
    function clearTopicFrames() {
      if (topicFlushTimer) clearTimeout(topicFlushTimer);
      topicFlushTimer = null;
      sentTopics.clear();
      retryTopics.clear();
      ackedOrder.clear();
      sentFrameTimes = [];
    }
    function pruneFrameTimes() {
      const now = monotonicNow();
      sentFrameTimes = sentFrameTimes.filter(
        (at) => now - at < CLIENT_FRAME_WINDOW_MS,
      );
    }
    // The latest moment one of these topics had no open connection before this one took it up.
    let coverageEndedAt = 0;
    function coverTopic(topic: string) {
      selectedTopics.add(topic);
      coverageEndedAt = Math.max(
        coverageEndedAt,
        coverage.endedAt.get(topic) ?? 0,
      );
      coverage.open.set(topic, (coverage.open.get(topic) ?? 0) + 1);
    }
    function uncoverTopic(topic: string) {
      selectedTopics.delete(topic);
      if (!sentTopics.has(topic)) retryTopics.delete(topic);
      const remaining = (coverage.open.get(topic) ?? 1) - 1;
      if (remaining > 0) {
        coverage.open.set(topic, remaining);
      } else {
        coverage.open.delete(topic);
        coverage.endedAt.set(topic, Date.now());
      }
    }
    for (const topic of topicKeyRef.current.split("\u0000")) coverTopic(topic);
    const firstConnectPredicate = (query: Query) =>
      refreshOnFirstConnect(query, coverageEndedAt);
    // The server refused a topic on this socket; its frame does not say which one.
    let denied = false;
    // Reads are checked once more when every topic is acknowledged: on the first socket, and
    // after a topic is added to an open one.
    let refreshOnAck = false;
    let hasOutage = false;
    // Set once a socket of this connection has closed: a later open (a reconnect) refreshes what
    // changed while disconnected; the first open refreshes only reads served from an old cache.
    let hasDisconnected = false;
    let isDisposed = false;
    let pausedForRecovery = false;
    let pausedForAuthentication = false;
    let stoppedForConnectionLimit = false;
    let sessionRefreshAttempted = false;
    let sessionCheckInFlight = false;
    // Disposal settles a pending check at once, so it clears its timer and retries nothing.
    const sessionCheckCancel = new AbortController();
    const expectedUserId = userId;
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
      setConnection({
        connectionKey: `${userId}\u0001${topicKeyRef.current}`,
        status: nextStatus,
        subscribedOrder: new Map(
          [...selectedTopics].flatMap((topic) => {
            const order = ackedOrder.get(topic);
            return order ? ([[topic, order]] as const) : [];
          }),
        ),
      });
    }

    function flushTopics() {
      if (topicFlushTimer) clearTimeout(topicFlushTimer);
      topicFlushTimer = null;
      if (socket?.readyState !== WebSocket.OPEN) return;
      pruneFrameTimes();
      const changes: Array<["unsubscribe" | "subscribe", string]> = [
        ...[...sentTopics]
          .filter((topic) => !selectedTopics.has(topic))
          .map((topic): ["unsubscribe", string] => ["unsubscribe", topic]),
        ...[...selectedTopics]
          .filter((topic) => !sentTopics.has(topic) || retryTopics.has(topic))
          .map((topic): ["subscribe", string] => ["subscribe", topic]),
      ];
      for (const [type, topic] of changes) {
        if (sentFrameTimes.length >= CLIENT_MAX_FRAMES_PER_WINDOW) {
          topicFlushTimer = setTimeout(
            flushTopics,
            Math.max(
              1,
              sentFrameTimes[0] + CLIENT_FRAME_WINDOW_MS - monotonicNow(),
            ),
          );
          return;
        }
        socket.send(JSON.stringify({ type, topic }));
        sentFrameTimes.push(monotonicNow());
        retryTopics.delete(topic);
        if (type === "subscribe") sentTopics.add(topic);
        else {
          sentTopics.delete(topic);
          ackedOrder.delete(topic);
        }
      }
    }

    // "available" only while every current topic is acknowledged on the open socket.
    function settle() {
      if (
        denied ||
        socket?.readyState !== WebSocket.OPEN ||
        [...selectedTopics].some((topic) => !ackedOrder.has(topic))
      ) {
        setStatus(hasOutage ? "unavailable" : "connecting");
        return;
      }
      retriesRef.current = 0;
      sessionRefreshAttempted = false;
      hasOutage = false;
      setStatus("available");
      // A read that mounted before the acknowledgement with a stale or invalidated cache is
      // refreshed once; the page's fresh reads are not asked again.
      if (refreshOnAck) {
        refreshOnAck = false;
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

    // Topics that change on an open or connecting socket are sent as frames: reconnecting would
    // leave the carried-over topics uncovered and read their fresh data again.
    function syncTopics() {
      const next = new Set(topicKeyRef.current.split("\u0000"));
      for (const topic of selectedTopics) {
        if (next.has(topic)) continue;
        uncoverTopic(topic);
      }
      const added = [...next].filter((topic) => !selectedTopics.has(topic));
      for (const topic of added) coverTopic(topic);
      if (added.length > 0) refreshOnAck = true;
      if (denied) {
        // Ask for every topic again: one that is still refused says so again.
        denied = false;
        hasOutage = false;
        ackedOrder.clear();
        for (const topic of sentTopics) retryTopics.add(topic);
      }
      flushTopics();
      settle();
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
      if (projectId && type === "project.customer_access_changed") {
        for (const query of queryClient
          .getQueryCache()
          .findAll({ queryKey: ["work-items", "detail"] })) {
          if (
            (query.state.data as { projectId?: string } | undefined)
              ?.projectId === projectId
          )
            queryKeys.push(query.queryKey);
        }
      }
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

    // Awaits the session check BEFORE retrying: an expired session stops after one failed open.
    function checkSessionThenReconnect() {
      sessionRefreshAttempted = true;
      if (sessionCheckInFlight) return;
      sessionCheckInFlight = true;
      void checkSessionOutcome(expectedUserId, sessionCheckCancel.signal).then(
        (outcome) => {
          sessionCheckInFlight = false;
          if (isDisposed) return;
          if (outcome === "confirmed_absent") pauseForAuthentication();
          else scheduleReconnect();
        },
      );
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
      // Every recovery cycle may recheck the session once, so one earlier valid check
      // cannot leave an expired session retrying forever.
      sessionRefreshAttempted = false;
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
      denied = false;
      ackedOrder.clear();
      refreshOnAck = !hasDisconnected;
      const nextSocket = new WebSocket(realtimeUrl());
      socket = nextSocket;
      socketRef.current = nextSocket;
      let opened = false;
      if (!hasOutage) setStatus("connecting");

      nextSocket.onopen = () => {
        if (isDisposed || socketRef.current !== nextSocket) return;
        opened = true;
        clearTopicFrames();
        flushTopics();
        stopPing();
        pingTimerRef.current = setInterval(() => {
          if (nextSocket.readyState === WebSocket.OPEN) {
            pruneFrameTimes();
            if (sentFrameTimes.length >= CLIENT_MAX_FRAMES_PER_WINDOW) return;
            sentFrameTimes.push(monotonicNow());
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
          if (frame.topic && sentTopics.has(frame.topic)) {
            ackedOrder.set(frame.topic, nextRealtimeOrder());
          }
          settle();
          return;
        }
        if (frame.type === "subscription_denied") {
          denied = true;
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
        clearTopicFrames();
        socketRef.current = null;
        if (isDisposed) return;
        denied = false;
        hasDisconnected = true;
        hasOutage = true;
        setStatus("unavailable");
        // The per-person connection limit is terminal for this tab, as for the legacy project
        // socket (#751): the server accepts each upgrade and closes it again, so reconnecting
        // would only repeat that while the other tabs stay open. The page keeps polling.
        if (
          event?.code === CONNECTION_LIMIT_CLOSE_CODE &&
          CONNECTION_LIMIT_CLOSE_REASONS.has(
            (event?.reason ?? "").toLowerCase(),
          )
        ) {
          stoppedForConnectionLimit = true;
          clearReconnectTimeout();
          return;
        }
        if (
          (!opened && !sessionRefreshAttempted) ||
          isSessionExpiryClose(event)
        ) {
          checkSessionThenReconnect();
          return;
        }
        scheduleReconnect();
      };
    }

    function scheduleReconnect() {
      if (isDisposed || pausedForAuthentication || stoppedForConnectionLimit)
        return;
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
    }

    window.addEventListener("online", resumeAfterRecovery);
    window.addEventListener("focus", resumeAfterRecovery);
    document.addEventListener("visibilitychange", resumeWhenVisible);
    syncTopicsRef.current = syncTopics;
    connect();
    return () => {
      isDisposed = true;
      syncTopicsRef.current = null;
      sessionCheckCancel.abort();
      window.removeEventListener("online", resumeAfterRecovery);
      window.removeEventListener("focus", resumeAfterRecovery);
      document.removeEventListener("visibilitychange", resumeWhenVisible);
      for (const topic of selectedTopics) uncoverTopic(topic);
      stopPing();
      clearTopicFrames();
      if (invalidationTimer) clearTimeout(invalidationTimer);
      invalidationTimer = null;
      // No final reread: what is still pending is only marked stale.
      for (const queryKey of pendingInvalidations.values()) markStale(queryKey);
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      if (socketRef.current === socket) socketRef.current = null;
      socket?.close();
    };
  }, [userId, idleKey, queryClient]);

  return {
    status,
    isUnavailable: status === "unavailable",
    subscribedOrder: connection.subscribedOrder,
  };
}
