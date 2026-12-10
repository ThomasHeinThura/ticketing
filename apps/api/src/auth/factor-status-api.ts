import db from "../database";
import { resolveEligibleSsoStepUpIdentity } from "../identity/oidc-step-up";
import { apiRouter, createRoute, jsonResponse, z } from "../openapi";
import { setShadowLegacyAuthorization } from "../permissions/shadow-context";
import {
  InactiveFactorIdentityError,
  loadLocalFactorState,
} from "./local-factor-service";
import {
  getPasswordCredential,
  isIncompleteBootstrapSession,
} from "./repository";

const availableMethodSchema = z.enum([
  "password",
  "totp",
  "backup_code",
  "sso_prompt_login",
]);

const factorStatusResponse = z.object({
  enabled: z.boolean(),
  required: z.boolean(),
  passwordRequiredForEnrollment: z.boolean(),
  hasLocalPassword: z.boolean(),
  policyMode: z.enum([
    "off",
    "optional",
    "required_staff",
    "required_role",
    "required_everyone",
  ]),
  availableMethods: z.array(availableMethodSchema),
});

const statusRoute = createRoute({
  method: "get",
  operationId: "getLocalFactorStatus",
  path: "/security/factors",
  tags: ["Authentication"],
  summary: "Get local factor status",
  description:
    "Returns the current user's local factor enrollment state and whether instance policy requires a factor. Never returns factor secrets or recovery codes.",
  responses: {
    200: jsonResponse("Current local factor state", factorStatusResponse),
    401: jsonResponse(
      "A session is required",
      z.object({ message: z.string() }),
    ),
    403: jsonResponse(
      "The caller's identity is inactive",
      z.object({ message: z.string() }),
    ),
    503: jsonResponse(
      "Factor policy could not be validated",
      z.object({ message: z.string() }),
    ),
  },
});

const factorStatus = apiRouter().openapi(statusRoute, async (c) => {
  if (!c.get("session") || c.get("apiKey")) {
    setShadowLegacyAuthorization(c, "denied");
    return c.json({ message: "Unauthorized" }, 401);
  }
  setShadowLegacyAuthorization(c, "allowed");
  try {
    const state = await loadLocalFactorState(c.get("userId"));
    const required =
      state.required || (await isIncompleteBootstrapSession(c.get("userId")));
    const credentials = await getPasswordCredential(c.get("userId"));
    const hasLocalPassword = credentials.some((credential) =>
      Boolean(credential.password),
    );
    const passwordRequiredForEnrollment = !state.enabled && hasLocalPassword;
    const availableMethods: Array<
      "password" | "totp" | "backup_code" | "sso_prompt_login"
    > = [];
    if (state.enabled) {
      availableMethods.push("totp", "backup_code");
    } else if (!required) {
      if (passwordRequiredForEnrollment) availableMethods.push("password");
      const session = c.get("session") as { id?: string } | null;
      if (session?.id) {
        const connection = await resolveEligibleSsoStepUpIdentity(db, {
          sessionId: session.id,
          userId: c.get("userId"),
          personId: state.personId,
        });
        if (connection) availableMethods.push("sso_prompt_login");
      }
    }
    c.header("Cache-Control", "no-store");
    return c.json(
      {
        enabled: state.enabled,
        required,
        passwordRequiredForEnrollment,
        hasLocalPassword,
        policyMode: state.policy.mode,
        availableMethods,
      },
      200,
    );
  } catch (error) {
    if (error instanceof InactiveFactorIdentityError) {
      setShadowLegacyAuthorization(c, "denied");
      return c.json({ message: "Forbidden" }, 403);
    }
    return c.json({ message: "Factor policy is unavailable" }, 503);
  }
});

export default factorStatus;
