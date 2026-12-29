import type { WSContext } from "hono/ws";
import { z } from "zod";
import db from "../database";
import {
  loadProjectAncestorIdsFor,
  loadProjectOwnerTeamIdFor,
} from "../project/hierarchy.repository";
import { evaluateProjectRead } from "../utils/has-project-reach";
import { validateWorkspaceAccess } from "../utils/validate-workspace-access";
import type {
  NativeAuthorizationInvalidation,
  NativeBroadcastMessage,
} from "./broadcast-adapter";
import { MAX_REALTIME_CONNECTIONS_PER_PERSON } from "./limits";
import { logRealtimeFailure } from "./log-realtime-failure";
import {
  authorizeProjectSocketRead,
  resolveSocketIdentity,
} from "./project-read-authorization";
import { findLiveWorkItemSocketScope } from "./repository";
import { validWindowId } from "./window-id";

type NativeCredential = {
  userId: string;
  apiKeyId?: string;
  apiKeyEnabled?: boolean;
  apiKeyOwnerUserId?: string;
  apiKeyPermissions?: Record<string, string[]> | null;
  impersonated?: boolean;
  portal: "agent" | "customer" | null;
};

type NativeConnection = {
  ws: WSContext;
  credential: NativeCredential;
  windowId?: string;
  reauthenticate: () => Promise<NativeCredential | null>;
  topics: Map<
    string,
    { projectId: string; workspaceId: string; customerVisible: boolean }
  >;
  pendingSubscriptions: Map<string, number>;
  nextTopicSeq: number;
  // Which subscribe installed each topic, so a recheck never drops a newer one.
  topicGenerations: Map<string, number>;
  suspendedTopics: Map<string, number>;
  // Rechecks run one at a time; the count tells a pending subscribe one was asked for.
  reauthQueue: Promise<void>;
  reauthSeq: number;
  // The newest count whose recheck has confirmed the credential; a subscribe waits for it.
  checkedReauthSeq: number;
  // Updates skipped only because their topic was suspended, sent again after a recheck.
  heldBroadcasts: NativeBroadcastMessage[];
  frameTimes: number[];
  reauthTimer: ReturnType<typeof setInterval>;
};

const subscribeSchema = z
  .object({ type: z.literal("subscribe"), topic: z.string().min(1).max(256) })
  .strict();
const unsubscribeSchema = z
  .object({ type: z.literal("unsubscribe"), topic: z.string().min(1).max(256) })
  .strict();
const pingSchema = z.object({ type: z.literal("ping") }).strict();
const clientFrameSchema = z.discriminatedUnion("type", [
  subscribeSchema,
  unsubscribeSchema,
  pingSchema,
]);
const authorizationInvalidationSchema = z
  .object({
    type: z.literal("identity.invalidate"),
    userId: z.string().min(1).max(256).optional(),
    workspaceId: z.string().min(1).max(256).optional(),
    projectId: z.string().min(1).max(256).optional(),
  })
  .strict()
  .refine(
    (message) =>
      message.userId !== undefined ||
      message.workspaceId !== undefined ||
      message.projectId !== undefined,
  );
const nativeConnections = new Set<NativeConnection>();
const MAX_FRAME_BYTES = 8 * 1024;
const MAX_TOPICS = 50;
const FRAME_WINDOW_MS = 1_000;
const MAX_FRAMES_PER_WINDOW = 20;
const REAUTH_INTERVAL_MS = 60_000;
const RECHECK_TIMEOUT_MS = 15_000;
const MAX_HELD_BROADCASTS = 64;

function send(connection: NativeConnection, message: Record<string, unknown>) {
  try {
    const bufferedAmount =
      (connection.ws.raw as { bufferedAmount?: number } | undefined)
        ?.bufferedAmount ?? 0;
    if (bufferedAmount > 64 * 1024) {
      connection.ws.close(1013, "realtime backpressure");
      removeNativeConnection(connection);
      return;
    }
    connection.ws.send(JSON.stringify(message));
  } catch {
    logRealtimeFailure();
    connection.ws.close(1011, "realtime delivery failed");
  }
}

export async function authorizeNativeTopic(
  credential: NativeCredential,
  topic: string,
): Promise<{
  projectId: string;
  workspaceId: string;
  customerVisible: boolean;
} | null> {
  if (!credential.userId) return null;
  if (topic.startsWith("project:")) {
    // #748: one rule for both sockets; see `authorizeProjectSocketRead`.
    const authorized = await authorizeProjectSocketRead(
      credential,
      topic.slice("project:".length),
    );
    if (!authorized) return null;
    return { ...authorized, customerVisible: true };
  }

  if (topic.startsWith("work_item:")) {
    const key = topic.slice("work_item:".length);
    if (!key || key.includes("\u0000")) return null;
    const identity = await resolveSocketIdentity(credential);
    if (!identity) return null;
    const item = await findLiveWorkItemSocketScope(identity, key);
    if (!item) return null;
    const facts = {
      projectId: item.projectId,
      workspaceId: item.workspaceId,
      organisationId: item.organisationId,
      ancestorProjectIds: await loadProjectAncestorIdsFor(
        db,
        db,
        identity,
        item.workspaceId,
        item.projectId,
      ),
      ownerTeamId: await loadProjectOwnerTeamIdFor(
        db,
        identity,
        item.workspaceId,
        item.projectId,
      ),
    } as const;
    const decision = evaluateProjectRead(
      identity,
      "work_item:read",
      "work_item",
      facts,
    );
    if (!decision?.reachable || !decision.capable) return null;
    try {
      await validateWorkspaceAccess(
        credential.userId,
        item.workspaceId,
        credential.apiKeyId,
      );
    } catch {
      return null;
    }
    if (
      credential.apiKeyPermissions &&
      !credential.apiKeyPermissions.work_item?.includes("read")
    )
      return null;
    return {
      projectId: item.projectId,
      workspaceId: item.workspaceId,
      customerVisible: true,
    };
  }
  return null;
}

export function addNativeConnection(
  ws: WSContext,
  credential: NativeCredential,
  reauthenticate: () => Promise<NativeCredential | null>,
  windowId?: string,
) {
  const samePersonConnections = [...nativeConnections].filter(
    (connection) => connection.credential.userId === credential.userId,
  );
  if (samePersonConnections.length >= MAX_REALTIME_CONNECTIONS_PER_PERSON) {
    ws.close(1008, "connection limit");
    return null;
  }
  const connection: NativeConnection = {
    ws,
    credential,
    windowId: validWindowId(windowId),
    reauthenticate,
    topics: new Map(),
    pendingSubscriptions: new Map(),
    nextTopicSeq: 0,
    topicGenerations: new Map(),
    suspendedTopics: new Map(),
    reauthQueue: Promise.resolve(),
    reauthSeq: 0,
    checkedReauthSeq: 0,
    heldBroadcasts: [],
    frameTimes: [],
    reauthTimer: setInterval(() => {
      void reauthorizeNativeConnection(connection);
    }, REAUTH_INTERVAL_MS),
  };
  nativeConnections.add(connection);
  return connection;
}

export async function handleNativeFrame(
  connection: NativeConnection,
  raw: string,
) {
  if (Buffer.byteLength(raw, "utf8") > MAX_FRAME_BYTES) {
    connection.ws.close(1009, "frame too large");
    return;
  }
  const now = Date.now();
  connection.frameTimes = connection.frameTimes.filter(
    (at) => now - at < FRAME_WINDOW_MS,
  );
  connection.frameTimes.push(now);
  if (connection.frameTimes.length > MAX_FRAMES_PER_WINDOW) {
    connection.ws.close(1008, "frame rate exceeded");
    return;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    connection.ws.close(1007, "invalid frame");
    return;
  }
  const parsed = clientFrameSchema.safeParse(decoded);
  if (!parsed.success) {
    connection.ws.close(1007, "invalid frame");
    return;
  }
  if (parsed.data.type === "ping") {
    send(connection, { type: "pong" });
    return;
  }
  const topic = parsed.data.topic;
  if (parsed.data.type === "unsubscribe") {
    connection.pendingSubscriptions.delete(topic);
    connection.topics.delete(topic);
    connection.topicGenerations.delete(topic);
    connection.suspendedTopics.delete(topic);
    send(connection, { type: "unsubscribed", topic });
    return;
  }
  if (connection.topics.has(topic)) {
    connection.pendingSubscriptions.delete(topic);
    send(connection, { type: "subscribed", topic });
    return;
  }
  const pendingOthers = connection.pendingSubscriptions.has(topic)
    ? connection.pendingSubscriptions.size - 1
    : connection.pendingSubscriptions.size;
  if (connection.topics.size + pendingOthers >= MAX_TOPICS) {
    connection.ws.close(1008, "subscription limit");
    return;
  }
  const token = ++connection.nextTopicSeq;
  connection.pendingSubscriptions.set(topic, token);
  let startedReauthSeq = connection.reauthSeq;
  let authorization: Awaited<ReturnType<typeof authorizeNativeTopic>>;
  try {
    while (true) {
      // A queued recheck may revoke the session: no topic is admitted before it has run.
      if (connection.checkedReauthSeq < connection.reauthSeq) {
        await connection.reauthQueue;
        if (
          !nativeConnections.has(connection) ||
          connection.pendingSubscriptions.get(topic) !== token
        )
          return;
        startedReauthSeq = connection.reauthSeq;
        continue;
      }
      const credential = connection.credential;
      authorization = await authorizeNativeTopic(credential, topic);
      if (
        !nativeConnections.has(connection) ||
        connection.pendingSubscriptions.get(topic) !== token
      )
        break;
      // A recheck asked for meanwhile, or an earlier one that replaced the
      // credential, can make this answer stale: ask again once it has run.
      if (
        connection.checkedReauthSeq < connection.reauthSeq ||
        connection.reauthSeq !== startedReauthSeq ||
        connection.credential !== credential
      ) {
        startedReauthSeq = connection.reauthSeq;
        await connection.reauthQueue;
        if (
          !nativeConnections.has(connection) ||
          connection.pendingSubscriptions.get(topic) !== token
        )
          return;
        continue;
      }
      break;
    }
  } catch (error) {
    if (connection.pendingSubscriptions.get(topic) === token)
      connection.pendingSubscriptions.delete(topic);
    throw error;
  }
  if (!nativeConnections.has(connection)) return;
  if (connection.pendingSubscriptions.get(topic) !== token) return;
  connection.pendingSubscriptions.delete(topic);
  if (!authorization) {
    send(connection, { type: "subscription_denied" });
    return;
  }
  if (!connection.topics.has(topic) && connection.topics.size >= MAX_TOPICS) {
    connection.ws.close(1008, "subscription limit");
    return;
  }
  connection.topics.set(topic, authorization);
  connection.suspendedTopics.delete(topic);
  connection.topicGenerations.set(topic, token);
  send(connection, { type: "subscribed", topic });
}

export function reauthorizeNativeConnection(connection: NativeConnection) {
  // Counted before queuing, so a pending subscribe sees it at once.
  connection.reauthSeq += 1;
  return enqueueReauthorization(connection);
}

function enqueueReauthorization(connection: NativeConnection) {
  const run = connection.reauthQueue.then(() => recheckConnection(connection));
  connection.reauthQueue = run.catch(() => {});
  return run;
}

async function recheckConnection(connection: NativeConnection) {
  if (!nativeConnections.has(connection)) return;
  const checkSeq = connection.reauthSeq;
  let timedOut = false;
  // After a timeout this work is abandoned: it must not change, send or close anything.
  const work = (async () => {
    try {
      const credential = await connection.reauthenticate();
      if (timedOut || !nativeConnections.has(connection)) return;
      if (
        !credential ||
        credential.userId !== connection.credential.userId ||
        credential.portal !== connection.credential.portal
      ) {
        connection.ws.close(1008, "session expired");
        removeNativeConnection(connection);
        return;
      }
      connection.credential = credential;
      connection.checkedReauthSeq = checkSeq;
      for (const topic of [...connection.topics.keys()]) {
        const generation = connection.topicGenerations.get(topic);
        const authorized = await authorizeNativeTopic(credential, topic);
        if (timedOut || !nativeConnections.has(connection)) return;
        if (
          !connection.topics.has(topic) ||
          connection.topicGenerations.get(topic) !== generation
        )
          continue;
        if (!authorized) {
          connection.topics.delete(topic);
          connection.topicGenerations.delete(topic);
          connection.suspendedTopics.delete(topic);
          send(connection, { type: "subscription_denied" });
          flushHeldBroadcasts(connection);
          if (!nativeConnections.has(connection)) return;
        } else {
          connection.topics.set(topic, authorized);
          if ((connection.suspendedTopics.get(topic) ?? 0) <= checkSeq) {
            connection.suspendedTopics.delete(topic);
            flushHeldBroadcasts(connection);
            if (!nativeConnections.has(connection)) return;
          }
        }
      }
      flushHeldBroadcasts(connection);
    } catch {
      if (timedOut || !nativeConnections.has(connection)) return;
      logRealtimeFailure();
      connection.ws.close(1008, "session expired");
      removeNativeConnection(connection);
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, RECHECK_TIMEOUT_MS);
    timer.unref();
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
  // A stuck lookup must not hold the queue: the browser reconnects and reads again.
  if (timedOut && nativeConnections.has(connection)) {
    connection.ws.close(1012, "realtime resync");
    removeNativeConnection(connection);
  }
}

export async function handleNativeAuthorizationInvalidation(
  input: unknown,
): Promise<void> {
  const parsed = authorizationInvalidationSchema.safeParse(input);
  if (!parsed.success) return;
  const message: NativeAuthorizationInvalidation = parsed.data;
  const checks: Promise<void>[] = [];
  for (const connection of nativeConnections) {
    if (message.userId && connection.credential.userId !== message.userId) {
      continue;
    }
    // A pending subscribe has no scope yet, so it cannot be ruled out.
    if (
      (message.workspaceId || message.projectId) &&
      connection.pendingSubscriptions.size === 0
    ) {
      const matches = [...connection.topics.values()].some(
        (topic) =>
          (!message.workspaceId || topic.workspaceId === message.workspaceId) &&
          (!message.projectId || topic.projectId === message.projectId),
      );
      if (!matches) continue;
    }
    connection.reauthSeq += 1;
    for (const [topic, sub] of connection.topics) {
      if (
        (!message.workspaceId || sub.workspaceId === message.workspaceId) &&
        (!message.projectId || sub.projectId === message.projectId)
      )
        connection.suspendedTopics.set(topic, connection.reauthSeq);
    }
    checks.push(enqueueReauthorization(connection));
  }
  await Promise.all(checks);
}

export function removeNativeConnection(connection: NativeConnection | null) {
  if (!connection) return;
  clearInterval(connection.reauthTimer);
  connection.topics.clear();
  connection.pendingSubscriptions.clear();
  connection.topicGenerations.clear();
  connection.suspendedTopics.clear();
  connection.heldBroadcasts.length = 0;
  nativeConnections.delete(connection);
}

function deliverToConnection(
  connection: NativeConnection,
  message: NativeBroadcastMessage,
) {
  if (
    message.initiator &&
    connection.windowId &&
    !connection.credential.apiKeyId &&
    connection.credential.userId === message.initiator.userId &&
    connection.windowId === message.initiator.windowId
  )
    return;
  let shouldHold = false;
  for (const topic of message.topics) {
    const subscription = connection.topics.get(topic);
    if (!subscription || subscription.projectId !== message.projectId) continue;
    if (connection.credential.portal === "customer" && !message.customerVisible)
      continue;
    if (connection.suspendedTopics.has(topic)) {
      shouldHold = true;
      continue;
    }
    send(connection, {
      type: message.eventType,
      topic,
      eventId: message.eventId,
      at: message.at,
      payload: { key: message.key },
    });
    return;
  }
  if (!shouldHold) return;
  if (connection.heldBroadcasts.length >= MAX_HELD_BROADCASTS) {
    connection.ws.close(1012, "realtime resync");
    removeNativeConnection(connection);
    return;
  }
  connection.heldBroadcasts.push(message);
}

// A topic a newer invalidation still suspends holds its updates again.
function flushHeldBroadcasts(connection: NativeConnection) {
  if (
    !nativeConnections.has(connection) ||
    connection.heldBroadcasts.length === 0
  )
    return;
  const held = connection.heldBroadcasts.splice(0);
  for (const message of held) {
    if (!nativeConnections.has(connection)) break;
    deliverToConnection(connection, message);
  }
}

export function deliverNativeBroadcast(message: NativeBroadcastMessage) {
  for (const connection of nativeConnections)
    deliverToConnection(connection, message);
}
