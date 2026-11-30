import type { Context } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hitFixedWindow = vi.fn();
vi.mock("../../../apps/api/src/mcp-oauth/rate-limit.repository", () => ({
  hitFixedWindow: (...args: unknown[]) => hitFixedWindow(...args),
}));

import {
  enforceSessionWriteLimit,
  SESSION_WRITE_LIMIT,
} from "../../../apps/api/src/auth/session-write-limit";

function context(input: {
  method: string;
  session?: { id: string } | null;
  apiKey?: unknown;
}) {
  const headers = new Map<string, string>();
  const c = {
    req: { method: input.method },
    get: (key: string) =>
      key === "session" ? (input.session ?? null) : (input.apiKey ?? null),
    header: (name: string, value: string) => headers.set(name, value),
  };
  return { c: c as unknown as Context, headers };
}

beforeEach(() => {
  hitFixedWindow.mockReset();
  hitFixedWindow.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
});

describe("enforceSessionWriteLimit", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE"])("charges %s", async (method) => {
    const { c } = context({ method, session: { id: "s1" } });
    await enforceSessionWriteLimit(c);
    expect(hitFixedWindow).toHaveBeenCalledWith(
      "session_write",
      expect.stringMatching(/^[0-9a-f]{64}$/u),
      SESSION_WRITE_LIMIT.windowMs,
      SESSION_WRITE_LIMIT.max,
    );
  });

  it.each(["GET", "HEAD", "OPTIONS"])("never charges %s", async (method) => {
    await enforceSessionWriteLimit(
      context({ method, session: { id: "s1" } }).c,
    );
    expect(hitFixedWindow).not.toHaveBeenCalled();
  });

  it("skips API-key requests so they are not double-limited", async () => {
    await enforceSessionWriteLimit(
      context({ method: "POST", session: { id: "s1" }, apiKey: { id: "k" } }).c,
    );
    expect(hitFixedWindow).not.toHaveBeenCalled();
  });

  it("keys on the session id, never storing it raw", async () => {
    await enforceSessionWriteLimit(
      context({ method: "POST", session: { id: "s1" } }).c,
    );
    await enforceSessionWriteLimit(
      context({ method: "POST", session: { id: "s2" } }).c,
    );
    const [first, second] = hitFixedWindow.mock.calls.map((call) => call[1]);
    expect(first).not.toBe(second);
    expect(first).not.toContain("s1");
  });

  it("refuses with 429, Retry-After and the API-key message shape", async () => {
    hitFixedWindow.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
    const { c, headers } = context({
      method: "DELETE",
      session: { id: "s1" },
    });
    await expect(enforceSessionWriteLimit(c)).rejects.toMatchObject({
      status: 429,
      message: expect.stringMatching(/^rate_limited: .* retry in 17s$/u),
    });
    expect(headers.get("Retry-After")).toBe("17");
  });

  it("fails closed with 503 when the store is unavailable", async () => {
    hitFixedWindow.mockRejectedValue(new Error("db down"));
    await expect(
      enforceSessionWriteLimit(
        context({ method: "POST", session: { id: "s1" } }).c,
      ),
    ).rejects.toMatchObject({ status: 503 });
  });
});
