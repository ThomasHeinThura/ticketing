import { afterEach, describe, expect, it, vi } from "vitest";

const logTaskDeskMock = vi.hoisted(() => vi.fn());
vi.mock("../../../apps/api/src/instance/observability/runtime", () => ({
  logTaskDesk: logTaskDeskMock,
}));

const authorizeProject = vi.hoisted(() => vi.fn());
vi.mock("../../../apps/api/src/ws/project-read-authorization", () => ({
  authorizeProjectSocketRead: authorizeProject,
  resolveSocketIdentity: vi.fn(),
}));

import {
  addNativeConnection,
  deliverNativeBroadcast,
  handleNativeAuthorizationInvalidation,
  handleNativeFrame,
  reauthorizeNativeConnection,
  removeNativeConnection,
} from "../../../apps/api/src/ws/native-work-item-realtime";
import { browserWindowOrigin } from "../../../apps/api/src/ws/window-id";

const flush = () => new Promise((done) => setTimeout(done, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function mockSocket(send = vi.fn()) {
  const closes: Array<[number | undefined, string | undefined]> = [];
  return {
    closes,
    ws: {
      send,
      close: (code?: number, reason?: string) => closes.push([code, reason]),
    } as never,
  };
}

describe("native realtime session re-authorization", () => {
  const connections: NonNullable<ReturnType<typeof addNativeConnection>>[] = [];

  afterEach(() => {
    logTaskDeskMock.mockReset();
    for (const connection of connections.splice(0)) {
      removeNativeConnection(connection);
    }
  });

  it.each(["unsubscribe", "replacement", "remove", "reauthorize"] as const)(
    "ignores delayed authorization after %s",
    async (race) => {
      const send = vi.fn();
      const socket = mockSocket(send);
      const credential = { userId: "race-user", portal: "agent" as const };
      const connection = addNativeConnection(
        socket.ws,
        credential,
        async () => credential,
      );
      if (!connection) throw new Error("connection limit unexpectedly reached");
      connections.push(connection);
      const topic = "project:p";
      const auth = { projectId: "p", workspaceId: "w" };
      let resolve!: (value: typeof auth | null) => void;
      authorizeProject.mockReset().mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      if (race === "reauthorize")
        connection.topics.set(topic, { ...auth, customerVisible: true });
      const pending =
        race === "reauthorize"
          ? reauthorizeNativeConnection(connection)
          : handleNativeFrame(
              connection,
              JSON.stringify({ type: "subscribe", topic }),
            );
      if (race === "reauthorize") await flush();
      if (race === "remove") removeNativeConnection(connection);
      else
        await handleNativeFrame(
          connection,
          JSON.stringify({ type: "unsubscribe", topic }),
        );
      if (race === "replacement") {
        authorizeProject.mockResolvedValueOnce(auth);
        await handleNativeFrame(
          connection,
          JSON.stringify({ type: "subscribe", topic }),
        );
      }
      resolve(race === "replacement" ? null : auth);
      await pending;
      expect(connection.topics.has(topic)).toBe(race === "replacement");
      expect(send.mock.calls.map(([frame]) => JSON.parse(frame).type)).toEqual(
        race === "remove"
          ? []
          : race === "replacement"
            ? ["unsubscribed", "subscribed"]
            : ["unsubscribed"],
      );
      send.mockClear();
      deliverNativeBroadcast({
        projectId: "p",
        topics: [topic],
        eventId: "e",
        eventType: "work_item.updated",
        at: "2026-11-12T00:00:00Z",
        key: "WI-1",
        customerVisible: true,
      });
      expect(send).toHaveBeenCalledTimes(race === "replacement" ? 1 : 0);
    },
  );

  const topic = "project:p";
  const allowed = { projectId: "p", workspaceId: "w" };
  const broadcast = {
    projectId: "p",
    topics: [topic],
    eventId: "e",
    eventType: "work_item.updated",
    at: "2026-11-12T00:00:00Z",
    key: "WI-1",
    customerVisible: true,
  };
  function openConnection(
    reauthenticate?: () => Promise<{
      userId: string;
      portal: "agent";
      apiKeyId?: string;
    }>,
  ) {
    const send = vi.fn();
    const credential = { userId: "serial-user", portal: "agent" as const };
    const connection = addNativeConnection(
      mockSocket(send).ws,
      credential,
      reauthenticate ?? (async () => credential),
    );
    if (!connection) throw new Error("connection limit unexpectedly reached");
    connections.push(connection);
    return { connection, send };
  }
  const subscribe = JSON.stringify({ type: "subscribe", topic });

  it("applies a newer denial when an older allowed recheck finishes first", async () => {
    const { connection, send } = openConnection();
    authorizeProject.mockReset().mockResolvedValueOnce(allowed);
    await handleNativeFrame(connection, subscribe);
    const older = deferred<typeof allowed>();
    const newer = deferred<null>();
    authorizeProject
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const periodic = reauthorizeNativeConnection(connection);
    const invalidation = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      projectId: "p",
    });
    await flush();
    older.resolve(allowed);
    await periodic;
    newer.resolve(null);
    await invalidation;
    expect(connection.topics.has(topic)).toBe(false);
    send.mockClear();
    deliverNativeBroadcast(broadcast);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "suspends a previously checked topic until the invalidation recheck finishes (allowed: %s)",
    async (stillAllowed) => {
      const { connection, send } = openConnection();
      const second = { projectId: "b", workspaceId: "w" };
      authorizeProject
        .mockReset()
        .mockResolvedValueOnce(allowed)
        .mockResolvedValueOnce(second);
      await handleNativeFrame(connection, subscribe);
      await handleNativeFrame(
        connection,
        JSON.stringify({ type: "subscribe", topic: "project:b" }),
      );
      const heldB = deferred<typeof second>();
      const heldA = deferred<typeof allowed | null>();
      authorizeProject
        .mockResolvedValueOnce(allowed)
        .mockReturnValueOnce(heldB.promise)
        .mockReturnValueOnce(heldA.promise)
        .mockResolvedValue(second);
      const periodic = reauthorizeNativeConnection(connection);
      await flush();
      const invalidation = handleNativeAuthorizationInvalidation({
        type: "identity.invalidate",
        projectId: "p",
      });
      send.mockClear();
      deliverNativeBroadcast(broadcast);
      expect(send).not.toHaveBeenCalled();
      heldB.resolve(second);
      await periodic;
      deliverNativeBroadcast(broadcast);
      expect(send).not.toHaveBeenCalled();
      heldA.resolve(stillAllowed ? allowed : null);
      await invalidation;
      send.mockClear();
      deliverNativeBroadcast(broadcast);
      expect(send).toHaveBeenCalledTimes(stillAllowed ? 1 : 0);
    },
  );

  it("keeps a topic suspended when a newer invalidation arrives during its recheck", async () => {
    const { connection, send } = openConnection();
    authorizeProject.mockReset().mockResolvedValueOnce(allowed);
    await handleNativeFrame(connection, subscribe);
    const older = deferred<typeof allowed>();
    const newer = deferred<typeof allowed>();
    authorizeProject
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const first = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      projectId: "p",
    });
    await flush();
    const second = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      projectId: "p",
    });
    older.resolve(allowed);
    await first;
    send.mockClear();
    deliverNativeBroadcast(broadcast);
    expect(send).not.toHaveBeenCalled();
    newer.resolve(allowed);
    await second;
    deliverNativeBroadcast(broadcast);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("suspends all sockets immediately and rechecks them in parallel", async () => {
    const first = openConnection();
    const second = openConnection();
    authorizeProject.mockReset().mockResolvedValue(allowed);
    await handleNativeFrame(first.connection, subscribe);
    await handleNativeFrame(second.connection, subscribe);
    const held = deferred<typeof allowed>();
    authorizeProject
      .mockReset()
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue(null);
    const periodic = reauthorizeNativeConnection(first.connection);
    await flush();
    const invalidation = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      projectId: "p",
    });
    first.send.mockClear();
    second.send.mockClear();
    deliverNativeBroadcast(broadcast);
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).not.toHaveBeenCalled();
    await flush();
    expect(second.connection.topics.has(topic)).toBe(false);
    expect(first.connection.topics.has(topic)).toBe(true);
    held.resolve(allowed);
    await periodic;
    await invalidation;
    expect(first.connection.topics.has(topic)).toBe(false);
  });

  it("serializes credential rechecks so an older result cannot overwrite a newer one", async () => {
    const older = deferred<{
      userId: string;
      portal: "agent";
      apiKeyId: string;
    }>();
    const newer = {
      userId: "serial-user",
      portal: "agent" as const,
      apiKeyId: "new",
    };
    const authenticate = vi
      .fn()
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce(newer);
    const { connection } = openConnection(authenticate);
    const first = reauthorizeNativeConnection(connection);
    const second = reauthorizeNativeConnection(connection);
    await flush();
    expect(authenticate).toHaveBeenCalledTimes(1);
    older.resolve({ ...newer, apiKeyId: "old" });
    await Promise.all([first, second]);
    expect(connection.credential).toEqual(newer);
  });

  it("keeps a newer subscription when an older recheck is denied", async () => {
    const { connection, send } = openConnection();
    authorizeProject.mockReset().mockResolvedValueOnce(allowed);
    await handleNativeFrame(connection, subscribe);
    const held = deferred<null>();
    authorizeProject
      .mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(allowed);
    const recheck = reauthorizeNativeConnection(connection);
    await flush();
    await handleNativeFrame(
      connection,
      JSON.stringify({ type: "unsubscribe", topic }),
    );
    await handleNativeFrame(connection, subscribe);
    held.resolve(null);
    await recheck;
    expect(connection.topics.has(topic)).toBe(true);
    expect(send.mock.calls.map(([frame]) => JSON.parse(frame).type)).toEqual([
      "subscribed",
      "unsubscribed",
      "subscribed",
    ]);
  });

  it.each([{ userId: "serial-user" }, { projectId: "p" }])(
    "rechecks a pending subscription invalidated by %o",
    async (target) => {
      const { connection, send } = openConnection();
      const stale = deferred<typeof allowed>();
      authorizeProject
        .mockReset()
        .mockReturnValueOnce(stale.promise)
        .mockResolvedValue(null);
      const pending = handleNativeFrame(connection, subscribe);
      await handleNativeAuthorizationInvalidation({
        type: "identity.invalidate",
        ...target,
      });
      stale.resolve(allowed);
      await pending;
      expect(authorizeProject).toHaveBeenCalledTimes(2);
      expect(connection.topics.has(topic)).toBe(false);
      expect(send.mock.calls.map(([frame]) => JSON.parse(frame).type)).toEqual([
        "subscription_denied",
      ]);
    },
  );

  it("rechecks a subscription whose credential was replaced while it was authorized", async () => {
    const identity = deferred<{
      userId: string;
      portal: "agent";
      apiKeyId: string;
    }>();
    const { connection } = openConnection(() => identity.promise);
    const stale = deferred<typeof allowed>();
    authorizeProject
      .mockReset()
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue(null);
    // The recheck is queued first, so only the credential shows it is newer.
    const recheck = reauthorizeNativeConnection(connection);
    const pending = handleNativeFrame(connection, subscribe);
    identity.resolve({
      userId: "serial-user",
      portal: "agent",
      apiKeyId: "narrowed",
    });
    await recheck;
    stale.resolve(allowed);
    await pending;
    expect(authorizeProject).toHaveBeenLastCalledWith(
      expect.objectContaining({ apiKeyId: "narrowed" }),
      "p",
    );
    expect(connection.topics.has(topic)).toBe(false);
  });

  it("does not exclude an invalid socket ID or a different authenticated user with the same ID", () => {
    const first = mockSocket();
    const second = mockSocket();
    const invalid = addNativeConnection(
      first.ws,
      { userId: "user-1", portal: "agent" },
      async () => ({ userId: "user-1", portal: "agent" }),
      "tab\n",
    );
    const other = addNativeConnection(
      second.ws,
      { userId: "user-2", portal: "agent" },
      async () => ({ userId: "user-2", portal: "agent" }),
      "tab",
    );
    if (!invalid || !other)
      throw new Error("connection limit unexpectedly reached");
    connections.push(invalid, other);
    for (const connection of [invalid, other])
      connection.topics.set("project:p", {
        projectId: "p",
        workspaceId: "w",
        customerVisible: true,
      });
    const message = {
      projectId: "p",
      topics: ["project:p"],
      eventId: "e",
      eventType: "work_item.updated",
      at: "2026-11-12T00:00:00Z",
      key: "WI-1",
      customerVisible: true,
    };
    deliverNativeBroadcast({
      ...message,
      initiator: browserWindowOrigin("user-1", "tab", true),
    });
    expect(
      (first.ws as { send: ReturnType<typeof vi.fn> }).send,
    ).toHaveBeenCalledTimes(1);
    expect(
      (second.ws as { send: ReturnType<typeof vi.fn> }).send,
    ).toHaveBeenCalledTimes(1);
    deliverNativeBroadcast({
      ...message,
      initiator: browserWindowOrigin("user-1", "tab\n", true),
    });
    expect(
      (first.ws as { send: ReturnType<typeof vi.fn> }).send,
    ).toHaveBeenCalledTimes(2);
    expect(
      (second.ws as { send: ReturnType<typeof vi.fn> }).send,
    ).toHaveBeenCalledTimes(2);
  });

  it("excludes only the authenticated initiating window and never exposes its identity", () => {
    const sockets = [
      mockSocket(),
      mockSocket(),
      mockSocket(),
      mockSocket(),
      mockSocket(),
      mockSocket(),
    ];
    const identities = [
      ["person-1", "window-1"],
      ["person-1", "window-2"],
      ["person-2", "window-3"],
      ["person-2", "window-1"],
      ["person-1", undefined],
      ["person-1", "window-1"],
    ] as const;
    for (const [index, [userId, windowId]] of identities.entries()) {
      const socket = sockets[index];
      if (!socket) throw new Error("missing test socket");
      const connection = addNativeConnection(
        socket.ws,
        {
          userId,
          portal: "agent",
          ...(index === 5 ? { apiKeyId: "key-1" } : {}),
        },
        async () => ({ userId, portal: "agent" }),
        windowId,
      );
      if (!connection) throw new Error("connection limit unexpectedly reached");
      connections.push(connection);
      connection.topics.set("project:project-1", {
        projectId: "project-1",
        workspaceId: "workspace-1",
        customerVisible: true,
      });
    }
    const message = {
      projectId: "project-1",
      topics: ["project:project-1"],
      eventId: "event-1",
      eventType: "work_item.updated",
      at: "2026-11-12T00:00:00Z",
      key: "WI-1",
      customerVisible: true,
    };
    deliverNativeBroadcast({
      ...message,
      initiator: { userId: "person-1", windowId: "window-1" },
    });
    expect(
      sockets.map(
        ({ ws }) =>
          (ws as { send: ReturnType<typeof vi.fn> }).send.mock.calls.length,
      ),
    ).toEqual([0, 1, 1, 1, 1, 1]);
    const secondSocket = sockets[1];
    if (!secondSocket) throw new Error("missing test socket");
    const payload = JSON.stringify(
      (secondSocket.ws as { send: ReturnType<typeof vi.fn> }).send.mock.calls,
    );
    expect(payload).not.toContain("window-1");
    expect(payload).not.toContain("person-1");
    deliverNativeBroadcast(message);
    expect(
      sockets.map(
        ({ ws }) =>
          (ws as { send: ReturnType<typeof vi.fn> }).send.mock.calls.length,
      ),
    ).toEqual([1, 2, 2, 2, 2, 2]);
  });

  it("reauthenticates only the identity targeted by a control invalidation", async () => {
    const firstSocket = mockSocket();
    const secondSocket = mockSocket();
    const firstReauthenticate = vi.fn(async () => null);
    const secondReauthenticate = vi.fn(async () => ({
      userId: "person-2",
      portal: "agent" as const,
    }));
    const first = addNativeConnection(
      firstSocket.ws,
      { userId: "person-1", portal: "agent" },
      firstReauthenticate,
    );
    const second = addNativeConnection(
      secondSocket.ws,
      { userId: "person-2", portal: "agent" },
      secondReauthenticate,
    );
    if (!first || !second)
      throw new Error("native connection limit unexpectedly reached");
    connections.push(first, second);

    await handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      userId: "person-1",
    });

    expect(firstReauthenticate).toHaveBeenCalledOnce();
    expect(secondReauthenticate).not.toHaveBeenCalled();
    expect(firstSocket.closes).toEqual([[1008, "session expired"]]);
    expect(secondSocket.closes).toEqual([]);
  });

  it("ignores malformed or untargeted private invalidation frames", async () => {
    const reauthenticate = vi.fn(async () => ({
      userId: "person-1",
      portal: "agent" as const,
    }));
    const socket = mockSocket();
    const connection = addNativeConnection(
      socket.ws,
      { userId: "person-1", portal: "agent" },
      reauthenticate,
    );
    if (!connection) throw new Error("connection limit unexpectedly reached");
    connections.push(connection);

    await handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
    });
    await handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      userId: "person-1",
      unexpected: "private-control-data",
    });

    expect(reauthenticate).not.toHaveBeenCalled();
    expect(socket.closes).toEqual([]);
  });

  it("logs send failures through the finite event without exception contents", async () => {
    const secret = "realtime-error-secret-should-not-be-logged";
    const send = vi.fn(() => {
      throw new Error(secret);
    });
    const socket = mockSocket(send);
    const connection = addNativeConnection(
      socket.ws,
      { userId: "person-1", portal: "agent" },
      async () => ({ userId: "person-1", portal: "agent" }),
    );
    if (!connection) throw new Error("connection limit unexpectedly reached");
    connections.push(connection);

    await handleNativeFrame(connection, JSON.stringify({ type: "ping" }));

    expect(socket.closes).toEqual([[1011, "realtime delivery failed"]]);
    expect(logTaskDeskMock).toHaveBeenCalledWith({
      module: "realtime",
      message: "realtime.failure",
      level: "error",
      result: "failed",
    });
    expect(JSON.stringify(logTaskDeskMock.mock.calls)).not.toContain(secret);
  });

  it("closes the socket when its session is revoked", async () => {
    const socket = mockSocket();
    const connection = addNativeConnection(
      socket.ws,
      { userId: "person-1", portal: "agent" },
      async () => null,
    );
    if (!connection) throw new Error("connection limit unexpectedly reached");
    connections.push(connection);

    await reauthorizeNativeConnection(connection);

    expect(socket.closes).toEqual([[1008, "session expired"]]);
  });

  it("closes the socket when re-authentication changes portal identity", async () => {
    const socket = mockSocket();
    const connection = addNativeConnection(
      socket.ws,
      { userId: "person-1", portal: "agent" },
      async () => ({ userId: "person-1", portal: "customer" }),
    );
    if (!connection) throw new Error("connection limit unexpectedly reached");
    connections.push(connection);

    await reauthorizeNativeConnection(connection);

    expect(socket.closes).toEqual([[1008, "session expired"]]);
  });
});
