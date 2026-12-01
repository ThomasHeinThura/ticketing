import { expect } from "vitest";
import { READ_ONLY_KEY_CAPABILITIES } from "../../../apps/api/src/api-key/capability-set";
import type { createApp } from "../../../apps/api/src/index";
import { mockAnonymousSession } from "./auth";
import {
  createStaffUser,
  enableRemoteMcp,
  registerClient,
  runOAuthFlow,
  type TokenBody,
} from "./mcp-oauth";

type App = ReturnType<typeof createApp>["app"];

/** Capabilities a write-enabled grant asks for in these tests (read set plus item writes). */
export const WRITE_GRANT_CAPABILITIES = [
  ...READ_ONLY_KEY_CAPABILITIES,
  "work_item:create",
  "work_item:update",
  "work_item:delete",
  "work_item:transition",
  "work_item:assign",
  "comment:create",
] as string[];

/** One JSON-RPC call to `POST /api/mcp`; headers default to a valid bearer. */
export function rpc(
  app: App,
  token: string | null,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  mockAnonymousSession();
  return app.request("/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
  });
}

export async function listToolNames(app: App, token: string) {
  const response = await rpc(app, token, {
    id: 1,
    method: "tools/list",
    params: {},
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const body = (await response.json()) as {
    result: { tools: Array<{ name: string }> };
  };
  return body.result.tools.map((tool) => tool.name);
}

export type ToolCallResult = {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
};

export async function callTool(
  app: App,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  const response = await rpc(app, token, {
    id: 2,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const body = (await response.json()) as {
    result?: ToolCallResult;
    error?: { message: string };
  };
  return body;
}

/** Replaces every `untrusted_content` wrapper (MC-15) by the data inside it. */
function unwrapUntrusted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unwrapUntrusted);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Object.keys(record).join() === "untrusted_content")
      return unwrapUntrusted(
        (record.untrusted_content as { data: unknown }).data,
      );
    return Object.fromEntries(
      Object.entries(record).map(([key, inner]) => [
        key,
        unwrapUntrusted(inner),
      ]),
    );
  }
  return value;
}

/** The JSON a tool returned, with the untrusted-content wrappers removed. */
export function toolJson(result: ToolCallResult | undefined): unknown {
  return unwrapUntrusted(JSON.parse(result?.content[0]?.text ?? "null"));
}

/** Remote MCP on, one registered client, and a token for `user` with the given capabilities. */
export async function connect(
  app: App,
  user: { userId: string; personId: string },
  capabilities?: string[],
  setup?: { client: Awaited<ReturnType<typeof registerClient>> },
): Promise<TokenBody & { grantId: string }> {
  const registered = setup?.client ?? (await registerClient());
  return runOAuthFlow(app, {
    client: registered.client,
    ...(registered.secret ? { secret: registered.secret } : {}),
    userId: user.userId,
    personId: user.personId,
    ...(capabilities ? { capabilities } : {}),
  });
}

export { createStaffUser, enableRemoteMcp, registerClient };
