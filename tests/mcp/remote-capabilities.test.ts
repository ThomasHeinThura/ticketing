import { expect, it } from "vitest";
import { TOOL_CAPABILITIES } from "../../packages/mcp/src/tool-capabilities.js";
import { registerTools } from "../../packages/mcp/src/tools/register.js";
import { isCapability } from "../../packages/permissions/src/capabilities.js";

it("classifies exactly the remote registrations using known TaskDesk capabilities", () => {
  const names: string[] = [];
  registerTools({ registerTool: (name: string) => names.push(name) } as never, {
    client: {} as never,
    includeLocalImport: false,
    includeRemoteOAuthOnly: true,
  });
  expect(names.sort()).toEqual(Object.keys(TOOL_CAPABILITIES).sort());
  for (const [tool, capabilities] of Object.entries(TOOL_CAPABILITIES)) {
    expect(
      capabilities.filter((name) => !isCapability(name)),
      tool,
    ).toEqual([]);
  }
});
