import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { upgradeWebSocket } from "@hono/node-server";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as localFactorService from "../../../apps/api/src/auth/local-factor-service";
import { createApp, createNodeServer } from "../../../apps/api/src/index";
import { renderObservabilityMetrics } from "../../../apps/api/src/instance/observability/runtime";
import * as nativeWorkItemRealtime from "../../../apps/api/src/ws/native-work-item-realtime";

// The local-factor rejection test needs an authenticated caller without a database;
// the control flag keeps every other test on the real authentication path.
const authControl = vi.hoisted(() => ({
  mode: "real" as "real" | "authenticated",
}));
vi.mock(
  "../../../apps/api/src/utils/authenticate-api-request",
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import("../../../apps/api/src/utils/authenticate-api-request")
      >();
    return {
      ...original,
      authenticateApiRequest: async (
        c: Parameters<typeof original.authenticateApiRequest>[0],
      ) => {
        if (authControl.mode !== "authenticated") {
          return original.authenticateApiRequest(c);
        }
        c.set("userId", "ws-upgrade-probe-user");
        c.set("user", { id: "ws-upgrade-probe-user" });
        c.set("session", { id: "ws-upgrade-probe-session", portal: "agent" });
      },
    };
  },
);

interface TestSocket {
  once(
    event: "unexpected-response",
    listener: (request: ClientRequest, response: IncomingMessage) => void,
  ): TestSocket;
  once(event: "open", listener: () => void): TestSocket;
  once(event: "error", listener: (error: Error) => void): TestSocket;
  once(
    event: "close",
    listener: (code: number, reason: Buffer) => void,
  ): TestSocket;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

type TestWebSocketConstructor = {
  new (url: string, options: { headers: Record<string, string> }): TestSocket;
};

const apiRequire = createRequire(
  new URL("../../../apps/api/package.json", import.meta.url),
);
const WebSocket = apiRequire("ws") as TestWebSocketConstructor;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function upgradeMetric(stage: string, reason: string): Promise<number> {
  const exposition = await renderObservabilityMetrics();
  const labels = `stage="${stage}",reason="${reason}"`;
  const match = new RegExp(
    `^taskdesk_ws_upgrade_events_total\\{${escapeRegExp(labels)}\\} (\\d+(?:\\.\\d+)?)$`,
    "mu",
  ).exec(exposition);
  return match?.[1] ? Number(match[1]) : 0;
}

function listening(server: ReturnType<typeof createNodeServer>["server"]) {
  return new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
}

function websocketUrl(
  server: ReturnType<typeof createNodeServer>["server"],
  path: string,
) {
  const address = server.address() as AddressInfo;
  return `ws://127.0.0.1:${address.port}${path}`;
}

function openContractSocket(url: string) {
  return new Promise<TestSocket>((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers: { host: "localhost:1337" },
    });
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

function closeCode(socket: TestSocket) {
  return new Promise<{ code: number; reason: string }>((resolve) => {
    socket.once("close", (code, reason) => {
      resolve({ code, reason: reason.toString() });
    });
  });
}

function rejectedHandshake(url: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode ?? 0));
    });
    socket.once("open", () => {
      socket.close();
      reject(new Error("rejected WebSocket handshake unexpectedly upgraded"));
    });
    socket.once("error", reject);
  });
}

function rawGet(port: number, path: string) {
  return new Promise<number>((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: { host: "localhost:1337" },
      },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 0));
      },
    );
    request.once("error", reject);
    request.end();
  });
}

/** The structured JSON lines the process logger writes to stdout while the spy is active. */
function captureStdoutLogs() {
  const records: Record<string, unknown>[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    for (const line of String(chunk).split("\n")) {
      try {
        records.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Not a structured log line.
      }
    }
    return true;
  }) as typeof process.stdout.write);
  return records;
}

function contractApp() {
  return createApp({
    registerAdditionalRoutes: (routes) => {
      routes.get(
        "/ws-contract/:mode",
        upgradeWebSocket(async (c) => {
          const mode = c.req.param("mode");
          if (mode === "refuse") {
            throw new HTTPException(403, { message: "Forbidden" });
          }
          return {
            onOpen(_event, ws) {
              if (mode === "limit") ws.close(1008, "connection limit");
            },
          };
        }),
      );
    },
  }).app;
}

describe("WebSocket upgrade contract", () => {
  const originalAgentUrl = process.env.TASKDESK_AGENT_URL;
  let closeServer: (() => Promise<unknown>) | undefined;

  beforeEach(() => {
    process.env.TASKDESK_AGENT_URL = "http://localhost:1337";
  });

  afterEach(async () => {
    await closeServer?.();
    closeServer = undefined;
    authControl.mode = "real";
    vi.restoreAllMocks();
    if (originalAgentUrl === undefined) {
      delete process.env.TASKDESK_AGENT_URL;
    } else {
      process.env.TASKDESK_AGENT_URL = originalAgentUrl;
    }
  });

  async function startContractServer(app = contractApp()) {
    const nodeServer = createNodeServer(app, 0, {
      shutdownAdapter: async () => {},
      forceAdapter: () => {},
    });
    closeServer = nodeServer.close;
    await listening(nodeServer.server);
    return nodeServer;
  }

  it("completes a real upgrade through the Node adapter on an ephemeral listener", async () => {
    const nodeServer = await startContractServer();
    const socket = await openContractSocket(
      websocketUrl(nodeServer.server, "/ws-contract/open"),
    );
    socket.close(1000, "done");
    const closed = await closeCode(socket);
    expect(closed.code).toBe(1000);
  });

  it("returns an HTTP refusal before upgrade without exposing upgrade machinery", async () => {
    const nodeServer = await startContractServer();
    await expect(
      rejectedHandshake(
        websocketUrl(nodeServer.server, "/ws-contract/refuse"),
        { host: "localhost:1337" },
      ),
    ).resolves.toBe(403);
  });

  it("delivers the explicit connection-limit close after a successful upgrade", async () => {
    const nodeServer = await startContractServer();
    const socket = await openContractSocket(
      websocketUrl(nodeServer.server, "/ws-contract/limit"),
    );
    const closed = await closeCode(socket);
    expect(closed).toEqual({ code: 1008, reason: "connection limit" });
  });

  it("closes a socket that sends far more than any route accepts", async () => {
    const nodeServer = await startContractServer();
    const socket = await openContractSocket(
      websocketUrl(nodeServer.server, "/ws-contract/open"),
    );
    socket.send("x".repeat(64 * 1024));
    expect((await closeCode(socket)).code).toBe(1009);
  });

  it("counts a host mismatch on a real socket endpoint without logging headers", async () => {
    const before = await upgradeMetric("rejected", "host_mismatch");
    const nodeServer = await startContractServer();

    await expect(
      rejectedHandshake(websocketUrl(nodeServer.server, "/api/ws/user"), {
        host: "unknown.example.test",
      }),
    ).resolves.toBe(404);

    expect((await upgradeMetric("rejected", "host_mismatch")) - before).toBe(1);
  });

  it("logs the exact rejection reason on a rejected upgrade warning, and none on other HTTP warnings", async () => {
    const records = captureStdoutLogs();
    const nodeServer = await startContractServer();
    const address = nodeServer.server.address() as AddressInfo;

    await expect(
      rejectedHandshake(websocketUrl(nodeServer.server, "/api/ws/user"), {
        host: "unknown.example.test",
      }),
    ).resolves.toBe(404);
    expect(
      await rawGet(address.port, "/api/no-such-route"),
    ).toBeGreaterThanOrEqual(400);

    const warnings = () =>
      records.filter((r) => r.messageKey === "http.request" && r.level === 40);
    await vi.waitFor(() =>
      expect(
        warnings().filter((r) => r.wsUpgradeRejectionReason !== undefined),
      ).toHaveLength(1),
    );
    const withReason = warnings().filter(
      (r) => r.wsUpgradeRejectionReason !== undefined,
    );
    expect(withReason[0]).toMatchObject({
      wsUpgradeRejectionReason: "host_mismatch",
    });
    // The ordinary 404 is a warning too, but carries no upgrade reason.
    await vi.waitFor(() => expect(warnings().length).toBeGreaterThanOrEqual(2));
    expect(
      warnings().filter((r) => r.wsUpgradeRejectionReason === undefined).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("counts an ordinary HTTP request to a socket endpoint as not_upgrade", async () => {
    const before = await upgradeMetric("rejected", "not_upgrade");
    const nodeServer = await startContractServer();
    const address = nodeServer.server.address() as AddressInfo;

    const status = await rawGet(address.port, "/api/ws/user");

    expect([401, 403, 404]).toContain(status);
    expect((await upgradeMetric("rejected", "not_upgrade")) - before).toBe(1);
  });

  it("counts a local-factor enrollment refusal as local_factor_required, never origin_mismatch", async () => {
    const beforeLocal = await upgradeMetric(
      "rejected",
      "local_factor_required",
    );
    const beforeOrigin = await upgradeMetric("rejected", "origin_mismatch");
    authControl.mode = "authenticated";
    vi.spyOn(localFactorService, "loadLocalFactorState").mockResolvedValue({
      policy: { mode: "required_everyone", requiredRoleId: null },
      required: true,
      enabled: false,
      setupCompleted: true,
      personId: "person-1",
      personSide: "staff",
    });
    // The origin policy reads the configured agent origin at module load, before the
    // file-level override to :1337, so this request keeps the setup.ts authority.
    process.env.TASKDESK_AGENT_URL = "http://localhost:5173";
    const nodeServer = await startContractServer();

    await expect(
      rejectedHandshake(websocketUrl(nodeServer.server, "/api/ws/user"), {
        host: "localhost:5173",
        origin: "http://localhost:5173",
      }),
    ).resolves.toBe(403);

    expect(
      (await upgradeMetric("rejected", "local_factor_required")) - beforeLocal,
    ).toBe(1);
    expect(
      (await upgradeMetric("rejected", "origin_mismatch")) - beforeOrigin,
    ).toBe(0);
  });

  it("logs realtime.failure without an unhandledRejection when handleNativeFrame rejects", async () => {
    const records = captureStdoutLogs();
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      authControl.mode = "authenticated";
      vi.spyOn(localFactorService, "loadLocalFactorState").mockResolvedValue({
        policy: { mode: "off", requiredRoleId: null },
        required: false,
        enabled: false,
        setupCompleted: true,
        personId: "person-1",
        personSide: "staff",
      });
      vi.spyOn(
        nativeWorkItemRealtime,
        "handleNativeFrame",
      ).mockRejectedValueOnce(new Error("simulated frame failure"));
      process.env.TASKDESK_AGENT_URL = "http://localhost:5173";
      const nodeServer = await startContractServer();
      const socket = new WebSocket(websocketUrl(nodeServer.server, "/api/ws"), {
        headers: {
          host: "localhost:5173",
          origin: "http://localhost:5173",
        },
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", reject);
      });
      socket.send(JSON.stringify({ type: "ping" }));
      await vi.waitFor(() => {
        expect(
          records.some(
            (record) =>
              record.messageKey === "realtime.failure" &&
              record.level === 50 &&
              record.result === "failed",
          ),
        ).toBe(true);
      });
      socket.close(1000, "done");
      await closeCode(socket);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });
});
