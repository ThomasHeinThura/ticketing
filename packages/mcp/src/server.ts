import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuthService } from "./auth/auth-service.js";
import { TaskDeskClient } from "./taskdesk/client.js";
import { registerTools } from "./tools/register.js";
import { validateApiUrl } from "./utils/normalize-base-url.js";

const require = createRequire(import.meta.url);
const { version: packageVersion } = require("../package.json") as {
  version: string;
};

export type McpServerEnv = {
  TASKDESK_API_URL?: string | undefined;
  TASKDESK_API_KEY?: string | undefined;
};

/**
 * Resolves the stdio MCP server's target API URL (`MC-12`):
 * defaults to `http://localhost:1337` when omitted and validates any configured
 * URL (`https://` required for remote hosts; `http://` limited to loopback).
 */
export function resolveMcpServerBaseUrl(
  env: Pick<McpServerEnv, "TASKDESK_API_URL"> = {
    TASKDESK_API_URL: process.env.TASKDESK_API_URL,
  },
): string {
  const configured = env.TASKDESK_API_URL?.trim();
  if (configured) {
    return validateApiUrl(configured);
  }
  return "http://localhost:1337";
}

export function createMcpServer(
  env: McpServerEnv = {
    TASKDESK_API_URL: process.env.TASKDESK_API_URL,
    TASKDESK_API_KEY: process.env.TASKDESK_API_KEY,
  },
): McpServer {
  const baseUrl = resolveMcpServerBaseUrl({
    TASKDESK_API_URL: env.TASKDESK_API_URL,
  });
  const clientId = "taskdesk-mcp";
  const apiKey = env.TASKDESK_API_KEY || undefined;
  const auth = new AuthService({ baseUrl, clientId, apiKey });
  const client = new TaskDeskClient({ baseUrl, auth });
  const server = new McpServer({
    name: "taskdesk-mcp",
    version: packageVersion,
  });
  registerTools(server, { client });
  return server;
}
