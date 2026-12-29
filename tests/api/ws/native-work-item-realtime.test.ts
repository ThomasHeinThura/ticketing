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
    } | null>,
  ) {
    const send = vi.fn();
    const socket = mockSocket(send);
    const credential = { userId: "serial-user", portal: "agent" as const };
    const connection = addNativeConnection(
      socket.ws,
      credential,
      reauthenticate ?? (async () => credential),
    );
    if (!connection) throw new Error("connection limit unexpectedly reached");
    connections.push(connection);
    return { connection, send, closes: socket.closes };
  }
  const frames = (send: ReturnType<typeof vi.fn>) =>
    send.mock.calls.map(([frame]) => JSON.parse(frame));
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
    // The update held during the suspension arrives first.
    expect(send).toHaveBeenCalledTimes(1);
    deliverNativeBroadcast(broadcast);
    expect(send).toHaveBeenCalledTimes(2);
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

  it("authorizes a subscribe with the credential a queued recheck replaced", async () => {
    const identity = deferred<{
      userId: string;
      portal: "agent";
      apiKeyId: string;
    }>();
    const { connection } = openConnection(() => identity.promise);
    authorizeProject.mockReset().mockResolvedValue(null);
    const recheck = reauthorizeNativeConnection(connection);
    const pending = handleNativeFrame(connection, subscribe);
    await flush();
    expect(authorizeProject).not.toHaveBeenCalled();
    identity.resolve({
      userId: "serial-user",
      portal: "agent",
      apiKeyId: "narrowed",
    });
    await Promise.all([recheck, pending]);
    expect(authorizeProject).toHaveBeenCalledOnce();
    expect(authorizeProject).toHaveBeenCalledWith(
      expect.objectContaining({ apiKeyId: "narrowed" }),
      "p",
    );
    expect(connection.topics.has(topic)).toBe(false);
  });

  it.each(["a new topic", "a resubscribed suspended topic"] as const)(
    "admits %s only after a queued session invalidation has checked the session",
    async (kind) => {
      const authenticate = vi
        .fn()
        .mockResolvedValueOnce({ userId: "serial-user", portal: "agent" })
        .mockResolvedValue(null);
      const { connection, send, closes } = openConnection(authenticate);
      authorizeProject.mockReset().mockResolvedValueOnce(allowed);
      await handleNativeFrame(connection, subscribe);
      const lookup = deferred<typeof allowed>();
      authorizeProject
        .mockReturnValueOnce(lookup.promise)
        .mockResolvedValue(allowed);
      const periodic = reauthorizeNativeConnection(connection);
      await flush();
      const invalidation = handleNativeAuthorizationInvalidation({
        type: "identity.invalidate",
        userId: "serial-user",
      });
      send.mockClear();
      const target = kind === "a new topic" ? "project:b" : topic;
      if (target === topic)
        await handleNativeFrame(
          connection,
          JSON.stringify({ type: "unsubscribe", topic }),
        );
      const lookups = authorizeProject.mock.calls.length;
      const pending = handleNativeFrame(
        connection,
        JSON.stringify({ type: "subscribe", topic: target }),
      );
      await flush();
      expect(authorizeProject).toHaveBeenCalledTimes(lookups);
      expect(connection.topics.has(target)).toBe(false);
      deliverNativeBroadcast({ ...broadcast, topics: [target] });
      lookup.resolve(allowed);
      await Promise.all([periodic, invalidation, pending]);
      expect(closes).toEqual([[1008, "session expired"]]);
      expect(authorizeProject).toHaveBeenCalledTimes(lookups);
      expect(frames(send).map((frame) => frame.type)).toEqual(
        target === topic ? ["unsubscribed"] : [],
      );
    },
  );

  it("sends the updates held during a recheck only for topics still allowed", async () => {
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
    authorizeProject.mockResolvedValueOnce(allowed).mockResolvedValueOnce(null);
    send.mockClear();
    const invalidation = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      workspaceId: "w",
    });
    deliverNativeBroadcast(broadcast);
    deliverNativeBroadcast({
      ...broadcast,
      projectId: "b",
      topics: ["project:b"],
      eventId: "revoked",
    });
    expect(send).not.toHaveBeenCalled();
    await invalidation;
    expect(frames(send)).toEqual([
      expect.objectContaining({ topic, eventId: "e" }),
      { type: "subscription_denied" },
    ]);
  });

  it("sends an update once on an active topic without holding it for a suspended one", async () => {
    const { connection, send } = openConnection();
    authorizeProject.mockReset().mockResolvedValueOnce(allowed);
    await handleNativeFrame(connection, subscribe);
    const held = deferred<typeof allowed>();
    authorizeProject
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue(allowed);
    const invalidation = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      projectId: "p",
    });
    await flush();
    await handleNativeFrame(
      connection,
      JSON.stringify({ type: "subscribe", topic: "project:alias" }),
    );
    send.mockClear();
    deliverNativeBroadcast({
      ...broadcast,
      topics: [topic, "project:alias"],
    });
    expect(frames(send).map((frame) => frame.topic)).toEqual(["project:alias"]);
    held.resolve(allowed);
    await invalidation;
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("delivers an unrelated project at once while another project is suspended", async () => {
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
    const held = deferred<typeof allowed>();
    authorizeProject
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue(second);
    send.mockClear();
    const invalidation = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      projectId: "p",
    });
    deliverNativeBroadcast({
      ...broadcast,
      projectId: "b",
      topics: ["project:b"],
    });
    expect(frames(send).map((frame) => frame.topic)).toEqual(["project:b"]);
    held.resolve(allowed);
    await invalidation;
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("closes the socket for a resync when more than 64 updates are held", async () => {
    const { connection, send, closes } = openConnection();
    authorizeProject.mockReset().mockResolvedValueOnce(allowed);
    await handleNativeFrame(connection, subscribe);
    const held = deferred<typeof allowed>();
    authorizeProject.mockReturnValueOnce(held.promise);
    send.mockClear();
    const invalidation = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      projectId: "p",
    });
    for (let index = 0; index < 64; index++) deliverNativeBroadcast(broadcast);
    expect(closes).toEqual([]);
    deliverNativeBroadcast(broadcast);
    expect(closes).toEqual([[1012, "realtime resync"]]);
    expect(connection.topics.size).toBe(0);
    held.resolve(allowed);
    await invalidation;
    expect(send).not.toHaveBeenCalled();
  });

  it("flushes an allowed topic's held updates in order before a later topic finishes", async () => {
    const { connection, send } = openConnection();
    const second = { projectId: "p", workspaceId: "w" };
    authorizeProject
      .mockReset()
      .mockResolvedValueOnce(allowed)
      .mockResolvedValueOnce(second);
    await handleNativeFrame(connection, subscribe);
    await handleNativeFrame(
      connection,
      JSON.stringify({ type: "subscribe", topic: "project:b" }),
    );
    const heldA = deferred<typeof allowed>();
    const heldB = deferred<typeof second>();
    authorizeProject
      .mockReturnValueOnce(heldA.promise)
      .mockReturnValueOnce(heldB.promise);
    send.mockClear();
    const invalidation = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      projectId: "p",
    });
    deliverNativeBroadcast({ ...broadcast, eventId: "held-1" });
    expect(send).not.toHaveBeenCalled();
    heldA.resolve(allowed);
    await flush();
    // Topic b is still awaiting, so a live broadcast for topic a must follow held-1.
    deliverNativeBroadcast({ ...broadcast, eventId: "live-2" });
    expect(frames(send).map((frame) => frame.eventId)).toEqual([
      "held-1",
      "live-2",
    ]);
    heldB.resolve(second);
    await invalidation;
  });

  it("drops a denied topic's held updates immediately so another topic keeps buffer headroom", async () => {
    const { connection, send, closes } = openConnection();
    const second = { projectId: "p", workspaceId: "w" };
    authorizeProject
      .mockReset()
      .mockResolvedValueOnce(allowed)
      .mockResolvedValueOnce(second);
    await handleNativeFrame(connection, subscribe);
    await handleNativeFrame(
      connection,
      JSON.stringify({ type: "subscribe", topic: "project:b" }),
    );
    const heldA = deferred<typeof allowed | null>();
    const heldB = deferred<typeof second>();
    authorizeProject
      .mockReturnValueOnce(heldA.promise)
      .mockReturnValueOnce(heldB.promise);
    send.mockClear();
    const invalidation = handleNativeAuthorizationInvalidation({
      type: "identity.invalidate",
      projectId: "p",
    });
    for (let index = 0; index < 40; index++)
      deliverNativeBroadcast({ ...broadcast, eventId: `denied-${index}` });
    heldA.resolve(null);
    await flush();
    for (let index = 0; index < 40; index++)
      deliverNativeBroadcast({
        ...broadcast,
        topics: ["project:b"],
        eventId: `b-${index}`,
      });
    expect(closes).toEqual([]);
    heldB.resolve(second);
    await invalidation;
    expect(frames(send).map((frame) => frame.eventId)).toEqual([
      undefined,
      ...Array.from({ length: 40 }, (_, index) => `b-${index}`),
    ]);
  });

  it.each(["reauthenticate", "topic lookup"] as const)(
    "closes the socket for a resync when the %s of a recheck hangs",
    async (hang) => {
      vi.useFakeTimers();
      try {
        const identity = deferred<null>();
        const lookup = deferred<null>();
        const { connection, send, closes } = openConnection(
          hang === "reauthenticate" ? () => identity.promise : undefined,
        );
        authorizeProject.mockReset().mockResolvedValueOnce(allowed);
        await handleNativeFrame(connection, subscribe);
        authorizeProject.mockReturnValue(lookup.promise);
        send.mockClear();
        const recheck = reauthorizeNativeConnection(connection);
        const queued = reauthorizeNativeConnection(connection);
        const pending = handleNativeFrame(
          connection,
          JSON.stringify({ type: "subscribe", topic: "project:b" }),
        );
        await vi.advanceTimersByTimeAsync(14_999);
        expect(closes).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(closes).toEqual([[1012, "realtime resync"]]);
        expect(connection.topics.size).toBe(0);
        await Promise.all([recheck, queued, pending, connection.reauthQueue]);
        // A late answer changes, sends and closes nothing.
        identity.resolve(null);
        lookup.resolve(null);
        await vi.advanceTimersByTimeAsync(0);
        expect(closes).toHaveLength(1);
        expect(send).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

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
