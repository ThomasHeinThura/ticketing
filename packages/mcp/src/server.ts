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
  NODE_ENV?: string | undefined;
};

/**
 * Resolves the stdio MCP server's target API URL (`MC-12`):
 * requires `https://` outside `NODE_ENV=development` and defaults to
 * `http://localhost:1337` only in development.
 */
export function resolveMcpServerBaseUrl(
  env: Pick<McpServerEnv, "TASKDESK_API_URL" | "NODE_ENV"> = {
    TASKDESK_API_URL: process.env.TASKDESK_API_URL,
    NODE_ENV: process.env.NODE_ENV,
  },
): string {
  const configured = env.TASKDESK_API_URL?.trim();
  if (configured) {
    return validateApiUrl(configured, { NODE_ENV: env.NODE_ENV });
  }
  if (env.NODE_ENV === "development") {
    return "http://localhost:1337";
  }
  throw new Error(
    "TASKDESK_API_URL is required outside development (https:// required; set NODE_ENV=development for http://localhost:1337).",
  );
}

export function createMcpServer(
  env: McpServerEnv = {
    TASKDESK_API_URL: process.env.TASKDESK_API_URL,
    TASKDESK_API_KEY: process.env.TASKDESK_API_KEY,
    NODE_ENV: process.env.NODE_ENV,
  },
): McpServer {
  const baseUrl = resolveMcpServerBaseUrl({
    TASKDESK_API_URL: env.TASKDESK_API_URL,
    NODE_ENV: env.NODE_ENV,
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
