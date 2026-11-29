import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import { setShadowLegacyAuthorization } from "../permissions/shadow-context";
import { requireSessionOnly } from "../utils/require-session-only";
import getIdToken from "./controllers/get-id-token";
import { idTokenSchema } from "./response";

const getIdTokenRoute = createRoute({
  method: "get",
  operationId: "getOAuthIdToken",
  path: "/id-token",
  middleware: [requireSessionOnly()] as const,
  tags: ["Authentication"],
  summary: "Get OAuth id token",
  description:
    "Get the id_token for the current user's custom OAuth account. Returns null when the user signed in another way. Browser session only: an API or MCP key is refused.",
  responses: {
    200: jsonResponse("The id_token if available", idTokenSchema),
    401: errorResponse("Authentication required"),
    403: errorResponse(
      "A browser session is required; API and MCP keys are refused",
    ),
  },
});

const oauth = apiRouter().openapi(getIdTokenRoute, async (c) => {
  const result = await getIdToken(c.get("userId"));
  setShadowLegacyAuthorization(c, "allowed");
  return c.json(result, 200);
});

export default oauth;
