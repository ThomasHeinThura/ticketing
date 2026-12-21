import type { Context } from "hono";
import type { BaseVariables } from "../openapi";
import type { ResolveIdentityInput } from "../permissions/resolve-identity";
import { apiKeyCapabilitySubset } from "../utils/require-api-key-permission-scope";

/** The exact credential-shaped identity input the workflow write/validation controllers use. */
export function workflowRequestIdentityInput(
  c: Context<{ Variables: BaseVariables & { workspaceId: string } }>,
): ResolveIdentityInput {
  const session = c.get("session") as { impersonatedBy?: string | null } | null;
  const apiKey = c.get("apiKey");
  return {
    userId: c.get("userId"),
    credential: apiKey
      ? "api_key"
      : session?.impersonatedBy
        ? "impersonation"
        : "session",
    ...(apiKey
      ? {
          apiKey: {
            enabled: apiKey.enabled,
            ownerUserId: apiKey.userId,
            capabilities: apiKeyCapabilitySubset(apiKey),
          },
        }
      : {}),
  };
}
