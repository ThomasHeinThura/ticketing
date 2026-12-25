import {
  isEmailOtpSignInDisabledByEnvironment,
  isLoginFormDisabledByEnvironment,
  portalForHost,
  resolveLocalAuthProviders,
} from "../auth";
import db from "../database";
import { isSecurityConfirmationRequired } from "../feature-flag/enforce";
import { resolveEligibleSsoStepUpIdentity } from "../identity/oidc-step-up";
import { getEmailProvider } from "../notification-provider/service";
import { apiRouter, createRoute, jsonResponse, z } from "../openapi";
import { setShadowLegacyAuthorization } from "../permissions/shadow-context";
import { normaliseTraceId } from "../permissions/shadow-middleware";
import {
  InactiveFactorIdentityError,
  loadLocalFactorState,
} from "./local-factor-service";
import { hashPassword } from "./password-hash";
import {
  getPasswordCredential,
  getUserEmailForStepUp,
  isIncompleteBootstrapSession,
  listLocalAuthPluginConfigRows,
  setInitialLocalPasswordForUser,
} from "./repository";
import {
  AUTHENTICATOR_ENROLLMENT_OPERATION,
  IDENTITY_LINK_CONFIRM_OPERATION,
  INITIAL_PASSWORD_SET_OPERATION,
} from "./step-up-ext";
import { runWithStepUp, stepUpTokenHeader } from "./step-up-spend";

const availableMethodSchema = z.enum([
  "password",
  "totp",
  "backup_code",
  "sso_prompt_login",
  "email_otp",
]);

const factorStatusQuery = z.object({
  workspaceId: z.string().min(1).max(128).optional(),
  operation: z.string().min(1).max(128).optional(),
});

const factorStatusResponse = z.object({
  enabled: z.boolean(),
  required: z.boolean(),
  passwordRequiredForEnrollment: z.boolean(),
  hasLocalPassword: z.boolean(),
  localPasswordEnabled: z.boolean(),
  stepUpRequired: z.boolean(),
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
  request: { query: factorStatusQuery },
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

const setPasswordBody = z
  .object({
    newPassword: z.string().min(8).max(128),
  })
  .strict();

const setPasswordRoute = createRoute({
  method: "post",
  operationId: "setInitialLocalPassword",
  path: "/security/password",
  tags: ["Authentication"],
  summary: "Set an initial local password for a passwordless signed-in user",
  description:
    "Allows an authenticated user without a local password to set one when local password sign-in is enabled for their portal and no local factor is enabled or required. The request must come from a fresh session and include an operation-bound step-up proof.",
  request: {
    headers: stepUpTokenHeader,
    body: {
      required: true,
      content: { "application/json": { schema: setPasswordBody } },
    },
  },
  responses: {
    200: jsonResponse("Local password set", z.object({ ok: z.literal(true) })),
    401: jsonResponse(
      "A session is required",
      z.object({ message: z.string() }),
    ),
    403: jsonResponse(
      "Forbidden, local password sign-in is disabled, or a fresh session or valid proof is required",
      z.object({ message: z.string() }),
    ),
    409: jsonResponse(
      "A local password is already configured",
      z.object({ message: z.string() }),
    ),
  },
});

async function isLocalPasswordEnabled(
  portal: "agent" | "customer",
): Promise<boolean> {
  const pluginRows = await listLocalAuthPluginConfigRows();
  return resolveLocalAuthProviders(portal, pluginRows).password;
}

const factorStatus = apiRouter()
  .openapi(statusRoute, async (c) => {
    if (!c.get("session") || c.get("apiKey")) {
      setShadowLegacyAuthorization(c, "denied");
      return c.json({ message: "Unauthorized" }, 401);
    }
    setShadowLegacyAuthorization(c, "allowed");
    try {
      const state = await loadLocalFactorState(c.get("userId"));
      const incompleteBootstrap = await isIncompleteBootstrapSession(
        c.get("userId"),
      );
      const required = state.required || incompleteBootstrap;
      const credentials = await getPasswordCredential(c.get("userId"));
      const hasLocalPassword = credentials.some((credential) =>
        Boolean(credential.password),
      );
      const passwordRequiredForEnrollment = !state.enabled && hasLocalPassword;
      const { workspaceId, operation } = c.req.valid("query");
      const portal =
        portalForHost(c.req.header("host")) === "customer"
          ? "customer"
          : "agent";
      const localPasswordEnabled = await isLocalPasswordEnabled(portal);
      const stepUpRequired =
        operation === AUTHENTICATOR_ENROLLMENT_OPERATION
          ? !state.enabled && !hasLocalPassword && !incompleteBootstrap
          : operation === INITIAL_PASSWORD_SET_OPERATION
            ? !state.enabled && !hasLocalPassword && !state.required
            : operation === "auth_local_methods_update" ||
                operation === "instance_features_update" ||
                operation === IDENTITY_LINK_CONFIRM_OPERATION
              ? true
              : await isSecurityConfirmationRequired(
                  workspaceId
                    ? { level: "workspace", workspaceId }
                    : { level: "instance" },
                );
      const availableMethods: Array<
        "password" | "totp" | "backup_code" | "sso_prompt_login" | "email_otp"
      > = [];
      const passwordlessEnrollmentProof =
        operation === AUTHENTICATOR_ENROLLMENT_OPERATION &&
        !state.enabled &&
        !hasLocalPassword &&
        !incompleteBootstrap;
      if (state.enabled) {
        availableMethods.push("totp", "backup_code");
      } else if (!required || passwordlessEnrollmentProof) {
        if (passwordRequiredForEnrollment && !passwordlessEnrollmentProof)
          availableMethods.push("password");
        const session = c.get("session") as { id?: string } | null;
        if (session?.id) {
          const connection = await resolveEligibleSsoStepUpIdentity(db, {
            sessionId: session.id,
            userId: c.get("userId"),
            personId: state.personId,
          });
          if (connection) availableMethods.push("sso_prompt_login");
        }
        if (!isEmailOtpSignInDisabledByEnvironment()) {
          const [userRow, emailProvider] = await Promise.all([
            getUserEmailForStepUp(c.get("userId")),
            getEmailProvider(),
          ]);
          if (userRow?.emailVerified && emailProvider?.enabled) {
            availableMethods.push("email_otp");
          }
        }
      }
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          enabled: state.enabled,
          required,
          passwordRequiredForEnrollment,
          hasLocalPassword,
          localPasswordEnabled,
          stepUpRequired,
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
  })
  .openapi(setPasswordRoute, async (c) => {
    const session = c.get("session") as {
      id?: string;
      impersonatedBy?: string | null;
    } | null;
    if (!session || c.get("apiKey")) {
      setShadowLegacyAuthorization(c, "denied");
      return c.json({ message: "Unauthorized" }, 401);
    }
    if (session.impersonatedBy) {
      setShadowLegacyAuthorization(c, "denied");
      return c.json({ message: "Forbidden" }, 403);
    }
    const portal =
      portalForHost(c.req.header("host")) === "customer" ? "customer" : "agent";
    if (
      isLoginFormDisabledByEnvironment() ||
      !(await isLocalPasswordEnabled(portal))
    ) {
      setShadowLegacyAuthorization(c, "denied");
      return c.json({ message: "local_password_disabled" }, 403);
    }
    const sessionId = session.id;
    if (!sessionId) {
      setShadowLegacyAuthorization(c, "denied");
      return c.json({ message: "Unauthorized" }, 401);
    }
    const { newPassword } = c.req.valid("json");
    const userId = c.get("userId");
    const hashed = await hashPassword(newPassword);
    try {
      const outcome = await runWithStepUp(
        c,
        { operation: INITIAL_PASSWORD_SET_OPERATION },
        (spend) =>
          setInitialLocalPasswordForUser({
            userId,
            sessionId,
            hashedPassword: hashed,
            portal,
            traceId: normaliseTraceId(c.req.header("x-request-id")),
            checkFactorState: (tx) => loadLocalFactorState(userId, tx),
            spend,
          }),
      );
      if (outcome === "forbidden") {
        setShadowLegacyAuthorization(c, "denied");
        return c.json({ message: "Forbidden" }, 403);
      }
      if (outcome === "stale_session") {
        setShadowLegacyAuthorization(c, "denied");
        return c.json({ message: "fresh_session_required" }, 403);
      }
      if (outcome === "already_set") {
        setShadowLegacyAuthorization(c, "denied");
        return c.json({ message: "password_already_set" }, 409);
      }
      setShadowLegacyAuthorization(c, "allowed");
      c.header("Cache-Control", "no-store");
      return c.json({ ok: true as const }, 200);
    } catch (error) {
      if (error instanceof InactiveFactorIdentityError) {
        setShadowLegacyAuthorization(c, "denied");
        return c.json({ message: "Forbidden" }, 403);
      }
      throw error;
    }
  });

export default factorStatus;
