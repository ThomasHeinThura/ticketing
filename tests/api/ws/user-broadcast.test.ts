import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../apps/api/src/events", () => ({
  subscribeToEvent: vi.fn(),
  publishEvent: vi.fn(),
}));

import {
  addUserConnection,
  broadcastToUser,
  initializeWebSocketAdapter,
  removeUserConnection,
  shutdownWebSocketAdapter,
} from "../../../apps/api/src/ws/index";
import { MAX_REALTIME_CONNECTIONS_PER_PERSON } from "../../../apps/api/src/ws/limits";

function makeFakeWs() {
  return {
    send: vi.fn(),
    close: vi.fn(),
    readyState: 1,
    raw: undefined,
    url: null,
    protocol: null,
  } as never;
}

function sendMock(ws: unknown) {
  return (ws as { send: ReturnType<typeof vi.fn> }).send;
}

describe("broadcastToUser", () => {
  const originalRedisUrl = process.env.TASKDESK_VALKEY_URL;

  beforeEach(async () => {
    delete process.env.TASKDESK_VALKEY_URL;
    await initializeWebSocketAdapter();
  });

  afterEach(async () => {
    await shutdownWebSocketAdapter();
    if (originalRedisUrl === undefined) {
      delete process.env.TASKDESK_VALKEY_URL;
    } else {
      process.env.TASKDESK_VALKEY_URL = originalRedisUrl;
    }
  });

  it("delivers a message to every socket the user has open", async () => {
    const first = makeFakeWs();
    const second = makeFakeWs();
    const connA = addUserConnection("user-1", first, async () => true);
    const connB = addUserConnection("user-1", second, async () => true);

    broadcastToUser("user-1", { type: "NOTIFICATION_CREATED" });

    await vi.waitFor(
      () => {
        expect(sendMock(first)).toHaveBeenCalled();
        expect(sendMock(second)).toHaveBeenCalled();
      },
      { timeout: 300 },
    );

    const [firstCall] = sendMock(first).mock.calls;
    if (firstCall === undefined) {
      throw new Error("expected send() to have been called at least once");
    }
    expect(JSON.parse(firstCall[0]).type).toBe("NOTIFICATION_CREATED");

    removeUserConnection("user-1", connA);
    removeUserConnection("user-1", connB);
  });

  it("does not deliver a message to a different user", async () => {
    const mine = makeFakeWs();
    const theirs = makeFakeWs();
    const connA = addUserConnection("user-1", mine, async () => true);
    const connB = addUserConnection("user-2", theirs, async () => true);

    broadcastToUser("user-1", { type: "NOTIFICATION_CREATED" });

    await vi.waitFor(
      () => {
        expect(sendMock(mine)).toHaveBeenCalled();
      },
      { timeout: 300 },
    );

    expect(sendMock(theirs)).not.toHaveBeenCalled();

    removeUserConnection("user-1", connA);
    removeUserConnection("user-2", connB);
  });

  it("still delivers locally when no adapter is initialised", async () => {
    await shutdownWebSocketAdapter();

    const ws = makeFakeWs();
    const conn = addUserConnection("user-1", ws, async () => true);

    broadcastToUser("user-1", { type: "NOTIFICATION_CREATED" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(sendMock(ws)).toHaveBeenCalled();

    if (conn) removeUserConnection("user-1", conn);
    await initializeWebSocketAdapter();
  });

  it("caps per-user connections at MAX_REALTIME_CONNECTIONS_PER_PERSON", () => {
    const conns: NonNullable<ReturnType<typeof addUserConnection>>[] = [];
    for (let i = 0; i < MAX_REALTIME_CONNECTIONS_PER_PERSON; i += 1) {
      const conn = addUserConnection(
        "user-cap",
        makeFakeWs(),
        async () => true,
      );
      expect(conn).not.toBeNull();
      if (conn) conns.push(conn);
    }
    const refused = addUserConnection(
      "user-cap",
      makeFakeWs(),
      async () => true,
    );
    expect(refused).toBeNull();

    const first = conns.shift();
    if (first) removeUserConnection("user-cap", first);

    const reopened = addUserConnection(
      "user-cap",
      makeFakeWs(),
      async () => true,
    );
    expect(reopened).not.toBeNull();
    if (reopened) conns.push(reopened);

    for (const conn of conns) {
      removeUserConnection("user-cap", conn);
    }
  });
});
