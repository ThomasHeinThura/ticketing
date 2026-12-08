import { randomUUID } from "node:crypto";
import type { WSContext } from "hono/ws";
import { subscribeToEvent } from "../events";
import type { RedisClient } from "../redis";
import { isRedisConfigured } from "../redis";
import type {
  BroadcastAdapter,
  BroadcastMessage,
  NativeAuthorizationInvalidation,
  NativeBroadcastMessage,
  ProjectBroadcastMessage,
  UserBroadcast,
  UserBroadcastMessage,
} from "./broadcast-adapter";
import {
  createLegacyConnectionAuthorization,
  LEGACY_AUTHORIZATION_REUSE_MS,
} from "./legacy-connection-authorization";
import { MAX_REALTIME_CONNECTIONS_PER_PERSON } from "./limits";
import { logRealtimeFailure } from "./log-realtime-failure";
import {
  deliverNativeBroadcast,
  handleNativeAuthorizationInvalidation,
} from "./native-work-item-realtime";

export {
  addNativeConnection,
  handleNativeFrame,
  reauthorizeNativeConnection,
  removeNativeConnection,
} from "./native-work-item-realtime";

import { InMemoryBroadcastAdapter } from "./in-memory-broadcast-adapter";
import {
  forceStopInboxPostgresRealtime,
  startInboxPostgresRealtime as startPostgresInboxRealtime,
  stopInboxPostgresRealtime,
} from "./inbox-postgres-realtime";
import { RedisBroadcastAdapter } from "./redis-broadcast-adapter";

const INSTANCE_ID = randomUUID();

type ProjectConnection = {
  ws: WSContext;
  userId: string;
  initiatorId: string;
  authorization: ReturnType<typeof createLegacyConnectionAuthorization>;
};

type UserConnection = {
  ws: WSContext;
  authorization: ReturnType<typeof createLegacyConnectionAuthorization>;
};

/**
 * User-scoped connections: tracks WebSocket connections keyed by userId.
 * Used for delivering user-targeted events like NOTIFICATION_CREATED.
 */
const userConnections = new Map<string, Set<UserConnection>>();

export function addUserConnection(
  userId: string,
  ws: WSContext,
  authorize: () => Promise<boolean> = async () => false,
): UserConnection | null {
  const existing = userConnections.get(userId);
  if (existing && existing.size >= MAX_REALTIME_CONNECTIONS_PER_PERSON) {
    return null;
  }
  if (!existing) {
    userConnections.set(userId, new Set());
  }
  const conn: UserConnection = {
    ws,
    authorization: createLegacyConnectionAuthorization(ws, authorize, () =>
      removeUserConnection(userId, conn),
    ),
  };
  userConnections.get(userId)?.add(conn);
  return conn;
}

export function removeUserConnection(
  userId: string,
  conn: UserConnection | null,
) {
  if (!conn) return;
  conn.authorization.dispose();
  const connections = userConnections.get(userId);
  if (connections) {
    connections.delete(conn);
    if (connections.size === 0) {
      userConnections.delete(userId);
    }
  }
}

export function broadcastToUser(userId: string, message: UserBroadcastMessage) {
  deliverToLocalUserConnections(userId, message);

  if (!adapter) {
    return;
  }

  void adapter
    .publishToUser({ userId, message, origin: INSTANCE_ID })
    .catch(() => logRealtimeFailure());
}

function deliverToLocalUserConnections(
  userId: string,
  message: UserBroadcastMessage,
) {
  const connections = userConnections.get(userId);
  if (!connections) return;

  const payload = JSON.stringify(message);
  for (const conn of connections) {
    void conn.authorization.check(payload);
  }
  if (connections.size === 0) {
    userConnections.delete(userId);
  }
}

/** Local-only notification invalidation; PostgreSQL LISTEN reaches every API process. */
export function deliverLocalNotificationInvalidation(userId: string) {
  deliverToLocalUserConnections(userId, { type: "NOTIFICATION_CREATED" });
}

function invalidateConnectedLocalUsers() {
  for (const userId of userConnections.keys()) {
    deliverLocalNotificationInvalidation(userId);
  }
}

/** Start this only for HTTP-owning API roles; jobs-only replicas do not LISTEN. */
export function startInboxRealtimeListener() {
  startPostgresInboxRealtime(
    deliverLocalNotificationInvalidation,
    invalidateConnectedLocalUsers,
  );
}

/**
 * Local connections: each instance tracks only its own WebSocket connections.
 */
const projectConnections = new Map<string, Set<ProjectConnection>>();

/**
 * Batching queues and timers local per-instance.
 * They accumulate messages before flushing to the broadcast adapter.
 */
const projectBroadcastQueues = new Map<
  string,
  Map<string, { message: ProjectBroadcastMessage; excludeInitiatorId?: string }>
>();
const projectBroadcastTimeouts = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

let adapter: BroadcastAdapter | null = null;
let shutdownPromise: Promise<void> | null = null;
let adapterBeingShutdown: BroadcastAdapter | null = null;
let shutdownForced = false;

// --- Subscribe to incoming broadcasts and deliver to local connections ---
export async function initializeWebSocketAdapter(
  options: { redisClientFactory?: () => RedisClient } = {},
) {
  if (adapter) return;
  if (shutdownForced) {
    throw new Error("WebSocket adapter was force-closed during shutdown");
  }

  const nextAdapter = isRedisConfigured()
    ? new RedisBroadcastAdapter(options.redisClientFactory)
    : new InMemoryBroadcastAdapter();

  try {
    await nextAdapter.subscribe((msg: BroadcastMessage) => {
      deliverToLocalConnections(
        msg.projectId,
        msg.message,
        msg.excludeInitiatorId,
      );
    });
    await nextAdapter.subscribeToUser((msg: UserBroadcast) => {
      if (msg.origin === INSTANCE_ID) {
        return;
      }
      deliverToLocalUserConnections(msg.userId, msg.message);
    });
    await nextAdapter.subscribeToNative((msg) => deliverNativeBroadcast(msg));
    await nextAdapter.subscribeToControl((message) => {
      if (message.type === "auth.reload") {
        void import("../auth")
          .then(({ reloadAuthConfiguration }) => reloadAuthConfiguration())
          .catch(() => logRealtimeFailure());
        return;
      }
      void handleNativeAuthorizationInvalidation(message).catch(() =>
        logRealtimeFailure(),
      );
      void reauthorizeLegacyConnections(message);
    });
  } catch {
    logRealtimeFailure();
    await nextAdapter.shutdown().catch(() => logRealtimeFailure());
    throw new Error("WebSocket adapter initialization failed");
  }

  adapter = nextAdapter;
  console.log(`📡 WebSockets Initialized using: "${adapter.constructor.name}"`);
}

/** Publish a private control-plane invalidation after its authority write commits. */
export async function invalidateNativeAuthorization(
  target: Omit<NativeAuthorizationInvalidation, "type">,
): Promise<void> {
  if (!target.userId && !target.workspaceId && !target.projectId) {
    throw new TypeError("At least one invalidation target is required");
  }
  const message: NativeAuthorizationInvalidation = {
    type: "identity.invalidate",
    ...target,
  };
  if (!adapter) {
    await Promise.all([
      handleNativeAuthorizationInvalidation(message),
      reauthorizeLegacyConnections(message),
    ]);
    return;
  }
  try {
    await adapter.publishControl(message);
  } catch {
    // The 60-second native authorization refresh is the recovery floor.
    logRealtimeFailure();
  }
}

/** Publish a stored-auth configuration change after its transaction commits. */
export async function publishAuthReload(): Promise<void> {
  const message = { type: "auth.reload" } as const;
  if (!adapter) return;
  try {
    await adapter.publishControl(message);
  } catch {
    // The documented 10-second DB poll remains the recovery path.
    logRealtimeFailure();
  }
}

export function shutdownWebSocketAdapter(): Promise<void> {
  if (shutdownPromise) return shutdownPromise;

  const currentAdapter = adapter;
  adapter = null;
  adapterBeingShutdown = currentAdapter;
  currentAdapter?.beginShutdown?.();
  const pendingQueues = [...projectBroadcastQueues.entries()];

  for (const timeout of projectBroadcastTimeouts.values()) {
    clearTimeout(timeout);
  }
  projectBroadcastTimeouts.clear();
  projectBroadcastQueues.clear();

  const cleanup = async () => {
    await stopInboxPostgresRealtime();
    if (currentAdapter) {
      await Promise.allSettled(
        pendingQueues.flatMap(([projectId, queue]) =>
          [...queue.values()].map(({ message, excludeInitiatorId }) =>
            currentAdapter.publish({ projectId, message, excludeInitiatorId }),
          ),
        ),
      );
      if (!shutdownForced) await currentAdapter.shutdown();
    }
  };

  shutdownPromise = cleanup().finally(() => {
    if (!shutdownForced) {
      adapterBeingShutdown = null;
      shutdownPromise = null;
    }
  });
  return shutdownPromise;
}

export function forceShutdownWebSocketAdapter(): void {
  if (shutdownForced) return;
  shutdownForced = true;
  adapter = null;
  for (const timeout of projectBroadcastTimeouts.values()) {
    clearTimeout(timeout);
  }
  projectBroadcastTimeouts.clear();
  projectBroadcastQueues.clear();
  adapterBeingShutdown?.forceShutdown?.();
  adapterBeingShutdown = null;
  forceStopInboxPostgresRealtime();
}

function deliverToLocalConnections(
  projectId: string,
  message: ProjectBroadcastMessage,
  excludeInitiatorId?: string,
) {
  const connections = projectConnections.get(projectId);
  if (!connections) return;

  const payload = JSON.stringify(message);
  for (const conn of connections) {
    if (excludeInitiatorId && conn.initiatorId === excludeInitiatorId) continue;
    void conn.authorization.check(payload);
  }
  if (connections.size === 0) {
    projectConnections.delete(projectId);
  }
}

/** Open legacy project sockets per person (#748), counted across every project. */
const projectConnectionsPerPerson = new Map<string, number>();

/**
 * Registers a legacy project socket, or returns `null` when this person already holds
 * `MAX_REALTIME_CONNECTIONS_PER_PERSON` of them (#748). The caller closes the refused socket.
 */
export function addConnectionWithinLimit(
  ...args: Parameters<typeof addConnection>
): ProjectConnection | null {
  const [, , userId] = args;
  if (
    (projectConnectionsPerPerson.get(userId) ?? 0) >=
    MAX_REALTIME_CONNECTIONS_PER_PERSON
  ) {
    return null;
  }
  return addConnection(...args);
}

export function addConnection(
  projectId: string,
  ws: WSContext,
  userId: string,
  initiatorId: string,
  authorize: () => Promise<boolean> = async () => false,
): ProjectConnection {
  if (!projectConnections.has(projectId)) {
    projectConnections.set(projectId, new Set());
  }
  const conn: ProjectConnection = {
    ws,
    userId,
    initiatorId,
    authorization: createLegacyConnectionAuthorization(
      ws,
      authorize,
      () => removeConnection(projectId, conn),
      LEGACY_AUTHORIZATION_REUSE_MS,
    ),
  };
  projectConnections.get(projectId)?.add(conn);
  projectConnectionsPerPerson.set(
    userId,
    (projectConnectionsPerPerson.get(userId) ?? 0) + 1,
  );
  return conn;
}

export function removeConnection(projectId: string, conn: ProjectConnection) {
  conn.authorization.dispose();
  const connections = projectConnections.get(projectId);
  if (connections) {
    // Only an actual removal releases a slot: a rejected socket is removed once by its
    // authorization and again by its close handler.
    if (connections.delete(conn)) {
      const remaining = (projectConnectionsPerPerson.get(conn.userId) ?? 1) - 1;
      if (remaining > 0)
        projectConnectionsPerPerson.set(conn.userId, remaining);
      else projectConnectionsPerPerson.delete(conn.userId);
    }
    if (connections.size === 0) {
      projectConnections.delete(projectId);
    }
  }
}

async function reauthorizeLegacyConnections(
  target: NativeAuthorizationInvalidation,
) {
  const checks: Array<Promise<void>> = [];
  for (const [userId, connections] of userConnections) {
    if (target.userId && target.userId !== userId) continue;
    for (const conn of connections)
      checks.push(conn.authorization.check(undefined, { fresh: true }));
  }
  for (const [projectId, connections] of projectConnections) {
    if (target.projectId && target.projectId !== projectId) continue;
    for (const conn of connections) {
      if (target.userId && target.userId !== conn.userId) continue;
      checks.push(conn.authorization.check(undefined, { fresh: true }));
    }
  }
  await Promise.all(checks);
}

export function broadcastToProject(
  projectId: string,
  message: ProjectBroadcastMessage,
  excludeInitiatorId?: string,
) {
  if (!adapter) {
    logRealtimeFailure();
    return;
  }

  if (!projectBroadcastQueues.has(projectId)) {
    projectBroadcastQueues.set(projectId, new Map());
  }

  const messageKey = `${message.type}:${message.taskId ?? ""}:${message.sourceTaskId ?? ""}:${message.targetTaskId ?? ""}`;
  const queue = projectBroadcastQueues.get(projectId);
  const previous = queue?.get(messageKey);
  queue?.set(messageKey, {
    message,
    excludeInitiatorId:
      previous && previous.excludeInitiatorId !== excludeInitiatorId
        ? undefined
        : excludeInitiatorId,
  });

  if (projectBroadcastTimeouts.has(projectId)) {
    return;
  }

  const timeout = setTimeout(() => {
    projectBroadcastTimeouts.delete(projectId);
    const queue = projectBroadcastQueues.get(projectId);
    projectBroadcastQueues.delete(projectId);

    if (!queue || !adapter) return;

    // Publish each queued message through the adapter
    for (const { message: msg, excludeInitiatorId: exId } of queue.values()) {
      void adapter
        .publish({
          projectId,
          message: msg,
          excludeInitiatorId: exId,
        })
        .catch(() => logRealtimeFailure());
    }
  }, 100);

  projectBroadcastTimeouts.set(projectId, timeout);
}

export async function broadcastNativeWorkItemHint(
  message: NativeBroadcastMessage,
) {
  if (!adapter) {
    logRealtimeFailure();
    return;
  }
  try {
    await adapter.publishNative(message);
  } catch {
    logRealtimeFailure();
  }
}

type TaskEvent = {
  id: string | undefined;
  projectId: string;
  userId: string;
  initiatorId?: string;
  taskId: string;
  sourceTaskId: string | undefined;
  targetTaskId: string | undefined;
};

const taskUpdateEvents = [
  "task.created",
  "task.updated",
  "task.deleted",
  "task.status_changed",
  "task.priority_changed",
  "task.unassigned",
  "task.assignee_changed",
  "task.due_date_changed",
  "task.title_changed",
  "task.description_changed",
  "task.label_assigned",
  "task.label_unassigned",
  "task.label_created",
  "task.label_deleted",
  "task-relation.created",
  "task-relation.deleted",
  "comment.created",
  "comment.deleted",
  "comment.updated",
];

subscribeToEvent<{
  taskId: string;
  userId: string;
  initiatorId?: string;
  type: string;
  content: string;
  fromProjectId: string;
  fromProjectName: string;
  toProjectId: string;
  toProjectName: string;
  oldStatus: string;
  newStatus: string;
}>("task.moved", async (data) => {
  const { fromProjectId, initiatorId, toProjectId, taskId } = data;

  broadcastToProject(
    toProjectId,
    { type: "TASK_MOVED", projectId: toProjectId, taskId },
    initiatorId,
  );
  broadcastToProject(
    fromProjectId,
    { type: "TASK_MOVED", projectId: fromProjectId, taskId },
    initiatorId,
  );
});

subscribeToEvent<{
  projectId: string;
  userId: string;
  initiatorId?: string;
}>("task-relation.refresh", async (data) => {
  const { projectId, initiatorId } = data;
  if (!projectId) return;

  broadcastToProject(
    projectId,
    {
      type: "TASK_RELATION_UPDATED",
      projectId,
      taskId: "",
      sourceTaskId: undefined,
      targetTaskId: undefined,
    },
    initiatorId,
  );
});

subscribeToEvent<{ notificationId: string; userId: string }>(
  "notification.created",
  async (data) => {
    if (data.userId) {
      broadcastToUser(data.userId, { type: "NOTIFICATION_CREATED" });
    }
  },
);

for (const eventName of taskUpdateEvents) {
  subscribeToEvent<TaskEvent>(eventName, async (data) => {
    const { projectId, initiatorId } = data;
    const taskId = data.taskId;

    if (!projectId || !taskId) return;
    let type: string;
    switch (eventName) {
      case "task.created":
        type = "TASK_CREATED";
        break;
      case "task.deleted":
        type = "TASK_DELETED";
        break;
      case "task-relation.created":
      case "task-relation.deleted":
        type = "TASK_RELATION_UPDATED";
        break;
      case "task.label_assigned":
      case "task.label_unassigned":
      case "task.label_created":
      case "task.label_deleted":
        type = "TASK_LABEL_UPDATED";
        break;
      case "comment.created":
      case "comment.deleted":
      case "comment.updated":
        type = "COMMENT_UPDATED";
        break;
      default:
        type = "TASK_UPDATED";
    }

    broadcastToProject(
      projectId,
      {
        type,
        projectId,
        taskId: taskId,
        sourceTaskId: data.sourceTaskId,
        targetTaskId: data.targetTaskId,
      },
      initiatorId,
    );
  });
}
