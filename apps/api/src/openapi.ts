import { OpenAPIHono, z } from "@hono/zod-openapi";
import type { Session, User } from "better-auth/types";
import { HTTPException } from "hono/http-exception";
import { installStrictPolicyRegistration } from "./permissions/strict-route-registration";

export { createRoute } from "@hono/zod-openapi";
export { z };

export type ApiKey = {
  id: string;
  userId: string;
  enabled: boolean;
  permissions: Record<string, string[]> | null;
  /** From the `api_key` extension row (MC-14); absent means a legacy personal, non-MCP key. */
  isMcp?: boolean;
  /** Present only for a workspace-owned service key (AK-7); personal and MCP keys omit it. */
  service?: {
    readonly workspaceId: string;
    readonly capabilities: readonly string[] | null;
  };
};

export type BaseVariables = {
  userId: string;
  userEmail: string;
  user: User | null;
  session: Session | null;
  apiKey?: ApiKey;
  appPublicOrigin?: string;
};

// createRoute({ middleware }) registers middleware BEFORE the request
// validators, so middleware must read the raw request, not c.req.valid().
export function apiRouter<V extends BaseVariables = BaseVariables>() {
  const router = new OpenAPIHono<{ Variables: V }>({
    defaultHook: (result) => {
      if (!result.success) {
        const issue = result.error.issues[0];
        const field = issue?.path.join(".");
        throw new HTTPException(400, {
          message: issue
            ? `${field || "request"}: ${issue.message}`
            : "Invalid request",
        });
      }
    },
  });
  return installStrictPolicyRegistration(router);
}

export const responseTimestamp = z
  .date()
  .openapi({ type: "string", format: "date-time" });

export const nullableResponseTimestamp = responseTimestamp
  .nullable()
  .openapi({ type: ["string", "null"], format: "date-time" });

// Declaring a non-2xx response widens an untagged InferResponseType on the
// frontend, so those call sites must tag the status: InferResponseType<T, 200>.
export function errorResponse(description: string) {
  return {
    description,
    content: { "text/plain": { schema: z.string() } },
  };
}

export function jsonResponse<T extends z.ZodType>(
  description: string,
  schema: T,
) {
  return {
    description,
    content: { "application/json": { schema } },
  };
}
