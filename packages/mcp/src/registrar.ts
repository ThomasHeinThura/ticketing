import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TaskDeskClient } from "./taskdesk/client.js";
import { toolIsVisible } from "./tool-capabilities.js";
import { registerTools, type ToolInvocation } from "./tools/register.js";

export { TaskDeskClient } from "./taskdesk/client.js";
export { TOOL_CAPABILITIES } from "./tool-capabilities.js";
export type { ToolInvocation } from "./tools/register.js";

/**
 * The remote (Streamable HTTP) server: every tool except `validate_import_bundle` and the
 * `import_bundle_*` tools, which read local files. It reads no environment and no files; the
 * caller supplies the client (with its in-process `fetch`) and, per request, the capabilities
 * the caller holds right now. Tools outside that set are not registered, so they are not
 * listed and a call to one is "unknown tool". The API still enforces every call.
 */
export function createRemoteMcpServer(opts: {
  client: TaskDeskClient;
  telemetry?: (invocation: ToolInvocation) => void;
  /** Omit to register every remote tool (no filtering). */
  capabilities?: ReadonlySet<string>;
  allowTool?: (name: string) => boolean;
  version?: string;
}): McpServer {
  const server = new McpServer({
    name: "taskdesk-mcp",
    version: opts.version ?? "remote",
  });
  const held = opts.capabilities;
  const register = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => unknown;
  const visible = {
    registerTool: (name: string, ...rest: unknown[]) =>
      opts.allowTool?.(name) !== false &&
      (held === undefined || toolIsVisible(name, held))
        ? register(name, ...rest)
        : undefined,
  };
  registerTools(visible as unknown as McpServer, {
    client: opts.client,
    includeLocalImport: false,
    includeRemoteOAuthOnly: true,
    ...(opts.telemetry ? { telemetry: opts.telemetry } : {}),
  });
  return server;
}
