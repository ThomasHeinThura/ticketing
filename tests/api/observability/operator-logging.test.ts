import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createTaskDeskLogger } from "../../../apps/api/src/observability/logger.js";
import { registeredRouteKey } from "../../../apps/api/src/observability/metrics.js";
import { defaultLogLevels } from "../../../apps/api/src/observability/settings.js";

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(String(chunk));
      callback();
    },
  });
  return { lines, stream };
}

describe("operator observability log allowlist", () => {
  it("emits fixed HTTP attribution without paths or request objects", () => {
    const sink = capture();
    const route = registeredRouteKey("GET", "/api/workspaces");
    const logger = createTaskDeskLogger(
      defaultLogLevels(),
      new Set([route]),
      sink.stream,
    );

    logger.log({
      module: "http",
      message: "http.request",
      level: "info",
      result: "ok",
      status: 200,
      statusClass: "2xx",
      durationMs: 12,
      route,
      attributionClass: "registered",
    });

    expect(JSON.parse(sink.lines[0] as string)).toMatchObject({
      module: "http",
      messageKey: "http.request",
      status: 200,
      route,
      attributionClass: "registered",
    });
    expect(sink.lines[0]).not.toContain("/api/workspaces?");
  });

  it("emits fixed operator anomaly labels and rejects mismatched events", () => {
    const sink = capture();
    const logger = createTaskDeskLogger(
      defaultLogLevels(),
      new Set(),
      sink.stream,
    );

    logger.log({
      module: "jobs",
      message: "operator.anomaly.opened",
      level: "error",
      result: "failed",
      operatorRule: "stale_import",
      operatorEvent: "opened",
      anomalyCount: 1,
      oldestAgeSeconds: 86400,
    });

    expect(JSON.parse(sink.lines[0] as string)).toMatchObject({
      module: "jobs",
      messageKey: "operator.anomaly.opened",
      operatorRule: "stale_import",
      operatorEvent: "opened",
      anomalyCount: 1,
      oldestAgeSeconds: 86400,
    });
    expect(() =>
      logger.log({
        module: "jobs",
        message: "operator.anomaly.opened",
        level: "error",
        result: "failed",
        operatorRule: "stale_import",
        operatorEvent: "resolved",
      }),
    ).toThrow(TypeError);
  });
});
