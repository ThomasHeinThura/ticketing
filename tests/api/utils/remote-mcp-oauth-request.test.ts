import { Hono } from "hono";

type Vars = { apiKey?: { id?: string; isMcp?: boolean; service?: unknown } };

import { describe, expect, it } from "vitest";
import { getConfiguredCustomerOrigin } from "../../../apps/api/src/auth";
import { markMcpTransport } from "../../../apps/api/src/mcp-oauth/transport-principal";
import { isRemoteMcpOAuthRequest } from "../../../apps/api/src/utils/require-session-only";

const principal = {
  keyId: "personal-mcp-key",
  grantId: "grant-1",
  clientId: "client-1",
  clientIp: null,
};

async function evaluate(input: {
  host: string;
  apiKey?: { id?: string; isMcp?: boolean; service?: unknown };
  transport?: boolean;
}) {
  const app = new Hono<{ Variables: Vars }>();
  app.get("/", (c) => {
    if (input.apiKey !== undefined) c.set("apiKey", input.apiKey);
    return c.json({ eligible: isRemoteMcpOAuthRequest(c) });
  });
  const request = new Request(`http://${input.host}/`, {
    headers: { host: input.host },
  });
  const response = input.transport
    ? await app.fetch(request, markMcpTransport(principal))
    : await app.fetch(request);
  return ((await response.json()) as { eligible: boolean }).eligible;
}

describe("isRemoteMcpOAuthRequest", () => {
  const agentHost = "ticketing.localhost";
  const customerHost = new URL(getConfiguredCustomerOrigin()).host;

  it("requires a personal MCP key, trusted transport marker and non-customer host", async () => {
    const valid = {
      host: agentHost,
      apiKey: { id: "key-1", isMcp: true },
      transport: true,
    };
    expect(await evaluate(valid)).toBe(true);
    expect(await evaluate({ ...valid, host: customerHost })).toBe(false);
    expect(
      await evaluate({ ...valid, apiKey: { id: "key-1", isMcp: false } }),
    ).toBe(false);
    expect(
      await evaluate({
        ...valid,
        apiKey: { id: "key-1", isMcp: true, service: { id: "service" } },
      }),
    ).toBe(false);
    expect(await evaluate({ ...valid, transport: false })).toBe(false);
    expect(await evaluate({ host: agentHost, transport: true })).toBe(false);
  });
});
