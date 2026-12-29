import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../apps/api/src/index";
import { renderObservabilityMetrics } from "../../../apps/api/src/instance/observability/runtime";

const createdRoots = new Set<string>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function attributionMetricValue(
  exposition: string,
  attributionClass: string,
  status: string,
): number {
  const labels = `class="${attributionClass}",status="${status}"`;
  const match = new RegExp(
    `^taskdesk_http_attribution_total\\{${escapeRegExp(labels)}\\} (\\d+(?:\\.\\d+)?)$`,
    "mu",
  ).exec(exposition);
  return match?.[1] ? Number(match[1]) : 0;
}

async function attributionSnapshot(attributionClass: string, status = "2xx") {
  return attributionMetricValue(
    await renderObservabilityMetrics(),
    attributionClass,
    status,
  );
}

function staticRootFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "taskdesk-attribution-static-"));
  createdRoots.add(root);
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(
    join(root, "index.html"),
    "<!doctype html><html><head><title>fixture</title></head><body></body></html>",
  );
  writeFileSync(join(root, "assets", "app-abcdefgh.js"), "export {};\n");
  return root;
}

function appFixture() {
  return createApp({ staticRoot: staticRootFixture() }).app;
}

function captureStdout() {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation(((
    chunk: unknown,
    ...rest: unknown[]
  ) => {
    lines.push(String(chunk));
    for (const value of rest) {
      if (typeof value === "function") {
        value();
        break;
      }
    }
    return true;
  }) as typeof process.stdout.write);
  return {
    lines,
    restore() {
      spy.mockRestore();
    },
  };
}

function httpRequestLogs(lines: string[]) {
  return lines
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((line) => line?.messageKey === "http.request");
}

const agentHost = { host: "localhost:5173" };

afterEach(() => {
  for (const root of createdRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  createdRoots.clear();
});

describe("HTTP serving attribution classes", () => {
  it("keeps a trusted registered API route in the registered class", async () => {
    const before = await attributionSnapshot("registered");
    const response = await appFixture().request("/api/public/health/live", {
      headers: agentHost,
    });

    expect(response.status).toBe(200);
    expect((await attributionSnapshot("registered")) - before).toBe(1);
  });

  it("keeps log and metric route attribution on the trusted template without raw identifiers", async () => {
    const before = await attributionSnapshot("registered", "4xx");
    const capture = captureStdout();
    let response: Response;
    try {
      response = await appFixture().request(
        "/api/workspaces/sensitive-fixture-identifier/api-keys",
        { headers: agentHost },
      );
    } finally {
      capture.restore();
    }

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect((await attributionSnapshot("registered", "4xx")) - before).toBe(1);
    const logs = httpRequestLogs(capture.lines);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      attributionClass: "registered",
      route: "GET /api/workspaces/{id}/api-keys",
      status: response.status,
    });
    for (const line of capture.lines) {
      expect(line).not.toContain("sensitive-fixture-identifier");
    }
  });

  it("separates static assets from unmatched API traffic", async () => {
    const before = await attributionSnapshot("static_asset");
    const response = await appFixture().request("/assets/app-abcdefgh.js", {
      headers: agentHost,
    });

    expect(response.status).toBe(200);
    expect((await attributionSnapshot("static_asset")) - before).toBe(1);
  });

  it("separates the extensionless SPA fallback from unmatched API traffic", async () => {
    const before = await attributionSnapshot("spa_fallback");
    const response = await appFixture().request("/client/attribution-probe", {
      headers: agentHost,
    });

    expect(response.status).toBe(200);
    expect((await attributionSnapshot("spa_fallback")) - before).toBe(1);
  });

  it("does not classify an extensionless document as the SPA fallback when index.html disappears after startup", async () => {
    const beforeUnknown = await attributionSnapshot("unknown_non_api", "4xx");
    const beforeSpa = await attributionSnapshot("spa_fallback", "4xx");
    const root = staticRootFixture();
    const { app } = createApp({ staticRoot: root });
    rmSync(join(root, "index.html"));

    const response = await app.request("/client/attribution-probe", {
      headers: agentHost,
    });

    expect(response.status).toBe(404);
    expect(
      (await attributionSnapshot("unknown_non_api", "4xx")) - beforeUnknown,
    ).toBe(1);
    expect((await attributionSnapshot("spa_fallback", "4xx")) - beforeSpa).toBe(
      0,
    );
  });

  it("counts an extensionless missing-static-root 503 as unknown_non_api, never the SPA fallback", async () => {
    const beforeUnknown = await attributionSnapshot("unknown_non_api", "5xx");
    const beforeSpa = await attributionSnapshot("spa_fallback", "5xx");
    const missingRoot = mkdtempSync(
      join(tmpdir(), "taskdesk-attribution-empty-"),
    );
    createdRoots.add(missingRoot);
    const { app } = createApp({ staticRoot: join(missingRoot, "absent") });

    const response = await app.request("/client/attribution-probe", {
      headers: agentHost,
    });

    expect(response.status).toBe(503);
    expect(
      (await attributionSnapshot("unknown_non_api", "5xx")) - beforeUnknown,
    ).toBe(1);
    expect((await attributionSnapshot("spa_fallback", "5xx")) - beforeSpa).toBe(
      0,
    );
  });

  it("separates credentialed CORS preflights from API route attribution", async () => {
    const before = await attributionSnapshot("cors_preflight");
    const response = await appFixture().request("/api/public/health/live", {
      method: "OPTIONS",
      headers: {
        ...agentHost,
        origin: "http://localhost:5173",
        "access-control-request-method": "GET",
      },
    });

    expect([200, 204]).toContain(response.status);
    expect((await attributionSnapshot("cors_preflight")) - before).toBe(1);
  });

  it("keeps an unregistered API path in the zero-noise unknown_api class", async () => {
    const before = await attributionSnapshot("unknown_api", "4xx");
    const response = await appFixture().request(
      "/api/attribution-fixture-not-registered",
      { headers: agentHost },
    );

    expect([401, 404]).toContain(response.status);
    expect((await attributionSnapshot("unknown_api", "4xx")) - before).toBe(1);
  });

  it("keeps a missing non-API asset out of the SPA fallback class", async () => {
    const before = await attributionSnapshot("unknown_non_api", "4xx");
    const response = await appFixture().request("/assets/missing-abcdefgh.js", {
      headers: agentHost,
    });

    expect(response.status).toBe(404);
    expect((await attributionSnapshot("unknown_non_api", "4xx")) - before).toBe(
      1,
    );
  });

  it("keeps an unknown-host document denial out of the SPA fallback class", async () => {
    const before = await attributionSnapshot("unknown_non_api", "4xx");
    const response = await appFixture().request("/client/attribution-probe", {
      headers: { host: "unknown.example.test" },
    });

    expect(response.status).toBe(404);
    expect((await attributionSnapshot("unknown_non_api", "4xx")) - before).toBe(
      1,
    );
  });

  it("detects the negative fixture of a composed route missing from the trusted registry", async () => {
    const before = await attributionSnapshot("registered_unattributed");
    const { app } = createApp({
      staticRoot: staticRootFixture(),
      registerAdditionalRoutes: (routes) => {
        routes.get("/attribution-negative-fixture", (c) => c.text("fixture"));
      },
    });

    const response = await app.request("/attribution-negative-fixture", {
      headers: agentHost,
    });

    expect(response.status).toBe(200);
    expect(
      (await attributionSnapshot("registered_unattributed")) - before,
    ).toBe(1);
  });
});
