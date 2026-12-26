import { EventEmitter } from "node:events";
import type { PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInboxPostgresRealtime,
  forceStopInboxPostgresRealtime,
  INBOX_NOTIFICATION_CHANNEL,
  parseInboxCreatedNotification,
  startInboxPostgresRealtime,
  stopInboxPostgresRealtime,
} from "../../../apps/api/src/ws/inbox-postgres-realtime";

const database = vi.hoisted(() => ({ pool: null as unknown }));
vi.mock("../../../apps/api/src/database", () => ({
  getDatabasePool: () => database.pool,
}));

class FakeListenerClient extends EventEmitter {
  queries: string[] = [];
  releases: Array<Error | undefined> = [];
  queryError: Error | null = null;
  emitQueryError = false;

  async query(query: string) {
    this.queries.push(query);
    if (this.queryError) {
      if (this.emitQueryError) this.emit("error", this.queryError);
      throw this.queryError;
    }
    return { rows: [] };
  }

  release(error?: Error) {
    this.releases.push(error);
  }

  notify(channel: string, payload: string) {
    this.emit("notification", { channel, payload });
  }
}

/** LISTEN stays pending until the test settles it; tracks overlapping queries. */
class PendingListenClient extends FakeListenerClient {
  inFlight = 0;
  maxInFlight = 0;
  holdUnlisten = false;
  settleListen!: { resolve: () => void; reject: (error: Error) => void };
  settleUnlisten!: { resolve: () => void; reject: (error: Error) => void };

  override async query(query: string) {
    this.queries.push(query);
    this.maxInFlight = Math.max(this.maxInFlight, ++this.inFlight);
    try {
      if (query.startsWith("LISTEN")) {
        await new Promise<void>((resolve, reject) => {
          this.settleListen = { resolve, reject };
        });
      } else if (this.holdUnlisten) {
        await new Promise<void>((resolve, reject) => {
          this.settleUnlisten = { resolve, reject };
        });
      }
      return { rows: [] };
    } finally {
      this.inFlight -= 1;
    }
  }
}

function makePool(clients: FakeListenerClient[]) {
  return {
    connect: vi.fn(async () => {
      const client = clients.shift();
      if (!client) throw new Error("No test client available");
      return client as unknown as PoolClient;
    }),
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("PostgreSQL inbox realtime listener", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("parses only bounded user-only payloads on the fixed channel", () => {
    expect(
      parseInboxCreatedNotification(
        INBOX_NOTIFICATION_CHANNEL,
        JSON.stringify({ userId: "user-1" }),
      ),
    ).toEqual({ userId: "user-1" });
    expect(
      parseInboxCreatedNotification("another_channel", '{"userId":"user-1"}'),
    ).toBeNull();
    expect(
      parseInboxCreatedNotification(
        INBOX_NOTIFICATION_CHANNEL,
        '{"userId":"user-1","commentId":"private"}',
      ),
    ).toBeNull();
    expect(
      parseInboxCreatedNotification(INBOX_NOTIFICATION_CHANNEL, "not-json"),
    ).toBeNull();
    expect(
      parseInboxCreatedNotification(
        INBOX_NOTIFICATION_CHANNEL,
        JSON.stringify({ userId: "x".repeat(257) }),
      ),
    ).toBeNull();
  });

  it("LISTENs on a dedicated client and delivers only local invalidations", async () => {
    const client = new FakeListenerClient();
    const pool = makePool([client]);
    const deliver = vi.fn();
    const listener = createInboxPostgresRealtime({
      pool,
      deliverLocalInvalidation: deliver,
    });

    listener.start();
    await flushMicrotasks();

    expect(client.queries).toEqual([`LISTEN ${INBOX_NOTIFICATION_CHANNEL}`]);
    client.notify(INBOX_NOTIFICATION_CHANNEL, '{"userId":"customer-1"}');
    client.notify("wrong_channel", '{"userId":"customer-2"}');
    client.notify(
      INBOX_NOTIFICATION_CHANNEL,
      '{"userId":"customer-3","resourceId":"must-not-pass"}',
    );
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith("customer-1");

    await listener.stop();
    expect(client.queries).toEqual([
      `LISTEN ${INBOX_NOTIFICATION_CHANNEL}`,
      `UNLISTEN ${INBOX_NOTIFICATION_CHANNEL}`,
    ]);
    expect(client.releases).toHaveLength(1);
  });

  it("reconnects with capped backoff after one deduplicated connection error", async () => {
    const broken = new FakeListenerClient();
    const recovered = new FakeListenerClient();
    const pool = makePool([broken, recovered]);
    const onReady = vi.fn();
    const listener = createInboxPostgresRealtime({
      pool,
      deliverLocalInvalidation: vi.fn(),
      onReady,
      baseRetryDelayMs: 100,
      maxRetryDelayMs: 200,
    });

    listener.start();
    await flushMicrotasks();
    const errorListener = broken.listeners("error")[0] as (
      error: Error,
    ) => void;
    errorListener(new Error("test disconnect"));
    errorListener(new Error("duplicate disconnect"));
    await flushMicrotasks();

    expect(broken.releases).toHaveLength(1);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(99);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(pool.connect).toHaveBeenCalledTimes(2);
    expect(recovered.queries).toEqual([`LISTEN ${INBOX_NOTIFICATION_CHANNEL}`]);
    expect(onReady).toHaveBeenCalledTimes(2);

    await listener.stop();
    expect(recovered.queries.at(-1)).toBe(
      `UNLISTEN ${INBOX_NOTIFICATION_CHANNEL}`,
    );
  });

  it("releases a client that resolves after stop without LISTENing or retrying", async () => {
    const client = new FakeListenerClient();
    let resolveConnect!: (client: PoolClient) => void;
    const pool = {
      connect: vi.fn(
        () =>
          new Promise<PoolClient>((resolve) => {
            resolveConnect = resolve;
          }),
      ),
    };
    const listener = createInboxPostgresRealtime({
      pool,
      deliverLocalInvalidation: vi.fn(),
      baseRetryDelayMs: 100,
    });

    listener.start();
    const stopping = listener.stop();
    resolveConnect(client as unknown as PoolClient);
    await stopping;
    await flushMicrotasks();

    expect(client.queries).toEqual([]);
    expect(client.releases).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pool.connect).toHaveBeenCalledTimes(1);
  });

  it("does not release twice when the client errors while LISTEN is pending", async () => {
    const client = new FakeListenerClient();
    client.queryError = new Error("LISTEN failed");
    client.emitQueryError = true;
    const pool = makePool([client]);
    const listener = createInboxPostgresRealtime({
      pool,
      deliverLocalInvalidation: vi.fn(),
      baseRetryDelayMs: 100,
    });

    listener.start();
    await flushMicrotasks();
    expect(client.releases).toHaveLength(1);
    await listener.stop();
    expect(client.releases).toHaveLength(1);
  });

  it("cancels reconnect and unlistens on graceful stop", async () => {
    const client = new FakeListenerClient();
    const pool = makePool([client]);
    const listener = createInboxPostgresRealtime({
      pool,
      deliverLocalInvalidation: vi.fn(),
      baseRetryDelayMs: 100,
    });

    listener.start();
    await flushMicrotasks();
    await listener.stop();
    await vi.advanceTimersByTimeAsync(1000);

    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(client.releases).toHaveLength(1);
  });

  it("waits for a pending LISTEN before UNLISTEN on stop, never overlapping queries", async () => {
    const client = new PendingListenClient();
    const listener = createInboxPostgresRealtime({
      pool: makePool([client]),
      deliverLocalInvalidation: vi.fn(),
    });

    listener.start();
    await flushMicrotasks();
    const stopping = Promise.all([listener.stop(), listener.stop()]);
    await flushMicrotasks();
    expect(client.queries).toEqual([`LISTEN ${INBOX_NOTIFICATION_CHANNEL}`]);
    expect(client.releases).toHaveLength(0);

    client.settleListen.resolve();
    await stopping;

    expect(client.queries).toEqual([
      `LISTEN ${INBOX_NOTIFICATION_CHANNEL}`,
      `UNLISTEN ${INBOX_NOTIFICATION_CHANNEL}`,
    ]);
    expect(client.maxInFlight).toBe(1);
    expect(client.releases).toHaveLength(1);
  });

  it.each(["error", "end"] as const)(
    "destroys cleanly with no unhandled rejection when the socket emits %s while LISTEN is pending",
    async (event) => {
      vi.useRealTimers();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const client = new PendingListenClient();
        const listener = createInboxPostgresRealtime({
          pool: makePool([client]),
          deliverLocalInvalidation: vi.fn(),
          baseRetryDelayMs: 60_000,
        });

        listener.start();
        await flushMicrotasks();
        client.emit(event, new Error("socket lost"));
        await flushMicrotasks();
        expect(client.releases).toHaveLength(1);
        expect(client.releases[0]).toBeInstanceOf(Error);

        client.settleListen.reject(new Error("LISTEN aborted"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).toEqual([]);
        expect(client.queries).toEqual([
          `LISTEN ${INBOX_NOTIFICATION_CHANNEL}`,
        ]);
        listener.forceStop();
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    },
  );

  it("handles a socket error while UNLISTEN is pending: destroys once, no uncaught error", async () => {
    const client = new PendingListenClient();
    client.holdUnlisten = true;
    const listener = createInboxPostgresRealtime({
      pool: makePool([client]),
      deliverLocalInvalidation: vi.fn(),
    });
    listener.start();
    await flushMicrotasks();
    client.settleListen.resolve();
    await flushMicrotasks();

    const stopping = listener.stop();
    await flushMicrotasks();
    expect(client.queries).toContain(`UNLISTEN ${INBOX_NOTIFICATION_CHANNEL}`);
    // The error handler must still be attached, or this emit would throw.
    expect(() => client.emit("error", new Error("socket lost"))).not.toThrow();
    client.settleUnlisten.reject(new Error("connection terminated"));
    await stopping;

    expect(client.releases).toHaveLength(1);
    expect(client.releases[0]).toBeInstanceOf(Error);
    // A late socket error after teardown stays swallowed.
    expect(() => client.emit("error", new Error("late"))).not.toThrow();
  });

  it("stops delivering notifications once UNLISTEN has started", async () => {
    const client = new PendingListenClient();
    client.holdUnlisten = true;
    const deliver = vi.fn();
    const listener = createInboxPostgresRealtime({
      pool: makePool([client]),
      deliverLocalInvalidation: deliver,
    });
    listener.start();
    await flushMicrotasks();
    client.settleListen.resolve();
    await flushMicrotasks();
    const payload = JSON.stringify({ userId: "user-1" });
    client.notify(INBOX_NOTIFICATION_CHANNEL, payload);
    expect(deliver).toHaveBeenCalledTimes(1);

    const stopping = listener.stop();
    await flushMicrotasks();
    client.notify(INBOX_NOTIFICATION_CHANNEL, payload);
    expect(deliver).toHaveBeenCalledTimes(1);
    client.settleUnlisten.resolve();
    await stopping;
    expect(client.releases).toEqual([undefined]);
  });

  it("destroys the client when UNLISTEN rejects without a socket error", async () => {
    const client = new PendingListenClient();
    client.holdUnlisten = true;
    const listener = createInboxPostgresRealtime({
      pool: makePool([client]),
      deliverLocalInvalidation: vi.fn(),
    });
    listener.start();
    await flushMicrotasks();
    client.settleListen.resolve();
    await flushMicrotasks();

    const stopping = listener.stop();
    await flushMicrotasks();
    client.settleUnlisten.reject(new Error("UNLISTEN timed out"));
    await stopping;

    expect(client.releases).toHaveLength(1);
    expect(client.releases[0]).toBeInstanceOf(Error);
    expect((client.releases[0] as Error).message).toBe("UNLISTEN timed out");
  });

  it("forceStopInboxPostgresRealtime destroys a client stuck in LISTEN or UNLISTEN through the process wrapper", async () => {
    const listening = new PendingListenClient();
    database.pool = makePool([listening]);
    startInboxPostgresRealtime(vi.fn());
    await flushMicrotasks();
    const stopping = stopInboxPostgresRealtime();
    await flushMicrotasks();
    // Graceful stop is hung behind LISTEN; the deadline's force stop must still reach it.
    forceStopInboxPostgresRealtime();
    await stopping;
    expect(listening.releases).toHaveLength(1);
    expect(listening.releases[0]).toBeInstanceOf(Error);
    expect(listening.queries).toEqual([`LISTEN ${INBOX_NOTIFICATION_CHANNEL}`]);

    const unlistening = new PendingListenClient();
    unlistening.holdUnlisten = true;
    database.pool = makePool([unlistening]);
    startInboxPostgresRealtime(vi.fn());
    await flushMicrotasks();
    unlistening.settleListen.resolve();
    await flushMicrotasks();
    const stoppingAgain = stopInboxPostgresRealtime();
    await flushMicrotasks();
    forceStopInboxPostgresRealtime();
    unlistening.settleUnlisten.reject(new Error("socket destroyed"));
    await stoppingAgain;
    expect(unlistening.releases).toHaveLength(1);
    expect(unlistening.releases[0]).toBeInstanceOf(Error);
  });

  it("forceStopInboxPostgresRealtime drains all overlapping stopping listeners after restart", async () => {
    const first = new PendingListenClient();
    first.holdUnlisten = true;
    const second = new PendingListenClient();
    second.holdUnlisten = true;
    database.pool = makePool([first, second]);

    startInboxPostgresRealtime(vi.fn());
    await flushMicrotasks();
    first.settleListen.resolve();
    await flushMicrotasks();
    const stopFirst = stopInboxPostgresRealtime();
    await flushMicrotasks();

    startInboxPostgresRealtime(vi.fn());
    await flushMicrotasks();
    second.settleListen.resolve();
    await flushMicrotasks();
    const stopSecond = stopInboxPostgresRealtime();
    await flushMicrotasks();

    forceStopInboxPostgresRealtime();
    expect(first.releases).toHaveLength(1);
    expect(first.releases[0]).toBeInstanceOf(Error);
    expect(second.releases).toHaveLength(1);
    expect(second.releases[0]).toBeInstanceOf(Error);

    first.settleUnlisten.reject(new Error("socket destroyed"));
    second.settleUnlisten.reject(new Error("socket destroyed"));
    await Promise.all([stopFirst, stopSecond]);
    expect(first.releases).toHaveLength(1);
    expect(second.releases).toHaveLength(1);

    // Repeat with the first listener stuck in LISTEN and the replacement stuck in UNLISTEN.
    const hungListen = new PendingListenClient();
    const hungUnlisten = new PendingListenClient();
    hungUnlisten.holdUnlisten = true;
    database.pool = makePool([hungListen, hungUnlisten]);

    startInboxPostgresRealtime(vi.fn());
    await flushMicrotasks();
    const stopHungListen = stopInboxPostgresRealtime();
    await flushMicrotasks();

    startInboxPostgresRealtime(vi.fn());
    await flushMicrotasks();
    hungUnlisten.settleListen.resolve();
    await flushMicrotasks();
    const stopHungUnlisten = stopInboxPostgresRealtime();
    await flushMicrotasks();

    forceStopInboxPostgresRealtime();
    expect(hungListen.releases).toHaveLength(1);
    expect(hungListen.releases[0]).toBeInstanceOf(Error);
    expect(hungUnlisten.releases).toHaveLength(1);
    expect(hungUnlisten.releases[0]).toBeInstanceOf(Error);

    hungUnlisten.settleUnlisten.reject(new Error("socket destroyed"));
    await Promise.all([stopHungListen, stopHungUnlisten]);
    expect(hungListen.releases).toHaveLength(1);
    expect(hungUnlisten.releases).toHaveLength(1);
  });

  it("does not accumulate error listeners on cleanly released pooled clients", async () => {
    const client = new PendingListenClient();
    const initialErrorListeners = client.listenerCount("error");
    const listener = createInboxPostgresRealtime({
      pool: makePool([client, client, client, client]),
      deliverLocalInvalidation: vi.fn(),
    });

    for (let i = 0; i < 4; i += 1) {
      listener.start();
      await flushMicrotasks();
      client.settleListen.resolve();
      await flushMicrotasks();
      await listener.stop();
    }

    expect(client.listenerCount("error")).toBe(initialErrorListeners);
  });
});
