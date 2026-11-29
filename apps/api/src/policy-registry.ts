/**
 * The route-policy registry, assembled.
 *
 * Every feature folder owns a `policy.ts` exporting a `PolicyMap`; this file is the list of
 * them, plus the policies for the surfaces that are registered directly on the app in
 * `index.ts` and so have no feature folder of their own — the `/auth/*` mount, the websocket
 * upgrade routes and the health probe.
 *
 * `tests/permissions/route-coverage.test.ts` walks **Hono's actual router** and fails on any
 * route that is not in here. Adding a route without a policy therefore fails the build, which
 * is the whole point of ADR 0010 and the reason issue #7 gates Throttle 1.
 *
 * **Scope note.** The inherited kaneo surface is not classified here. Final route-by-route
 * classification of what survives #6 belongs to #8, and every inherited route still awaiting a
 * verdict is listed in `tests/permissions/inherited-uncovered.json`, which shrinks to nothing
 * as #8 lands. What is declared below is the machinery's proof of life: one of each surface
 * the coverage test has to account for.
 *
 * **`GET /api/asset/{id}` was moved below the auth guard** in `index.ts` as part of this
 * classification pass (issue #8), which is what H2's own text names as the fix for the
 * exact example it uses (`isWithinAuthGuardScope()`,
 * `packages/permissions/src/route-coverage.ts`) — its handler calls `loadReachableAsset`,
 * which requires a real bearer/API-key/session credential and then checks workspace reach
 * in the same query, so it was never actually public; it just sat above the guard. Its
 * policy now lives in `apps/api/src/asset/policy.ts`, wired below like every other feature
 * folder.
 */

import {
  createPolicyRegistry,
  type PolicyMap,
  type PolicyRegistry,
  policyKind,
  type RegistryEntry,
  validatePolicy,
} from "@taskdesk/permissions";
import { activityPolicies } from "./activity/policy";
import { agilePolicies } from "./agile/policy";
import { announcementPolicies } from "./announcement/policy";
import { apiKeyPolicies } from "./api-key/policy";
import { approvalPolicies } from "./approval/policy";
import { assetPolicies } from "./asset/policy";
import { attachmentPolicies } from "./attachment/policy";
import {
  auditPolicies,
  instanceTerminologyHistoryPolicy,
  projectAutomationHistoryPolicy,
  settingsHistoryPolicies,
} from "./audit/policy";
import type { SettingsHistoryEntityType } from "./audit/schema";
import { factorStatusPolicies } from "./auth/factor-status-policy";
import { automationPolicies } from "./automation/policy";
import { cannedResponsePolicies } from "./canned-response/policy";
import { capabilitiesPolicies } from "./capabilities/policy";
import { columnPolicies } from "./column/policy";
import { commentPolicies } from "./comment/policy";
import { configPolicies } from "./config/policy";
import { customFieldPolicies } from "./custom-field/policy";
import { customerInvitationPolicies } from "./customer-invitation/policy";
import { customerOrganisationPolicies } from "./customer-organisation/policy";
import { externalLinkPolicies } from "./external-link/policy";
import { featureFlagPolicies } from "./feature-flag/policy";
import { accountLinkPolicies } from "./identity/account-link-policy";
import { identityConnectionDeletionPolicies } from "./identity/connection-deletion-policy";
import { homeRealmPolicies } from "./identity/home-realm-policy";
import { agentSignInConnectionsPolicies } from "./identity/sign-in-connections-policy";
import { importPolicies } from "./imports/policy";
import { instancePolicies } from "./instance/policy";
import { intakePolicies } from "./intake/policy";
import { invitationPolicies } from "./invitation/policy";
import { kbPolicies } from "./kb/policy";
import { labelPolicies } from "./label/policy";
import { mcpOAuthPolicies } from "./mcp-oauth/policy";
import { mcpTelemetryPolicies } from "./mcp-telemetry/policy";
import { meIdentityPolicies } from "./me-identity/policy";
import { notificationPolicies } from "./notification/policy";
import { portalCanonicalPreferencesPolicies } from "./notification/portal-canonical-preferences-policy";
import { portalNotificationPolicies } from "./notification/portal-inbox-policy";
import { preferenceHandoffPolicies } from "./notification/preference-handoff-policy";
import { notificationPreferencesPolicies } from "./notification-preferences/policy";
import { notificationProviderPolicies } from "./notification-provider/policy";
import { oauthPolicies } from "./oauth/policy";
import { pagesPolicies } from "./pages/policy";
import { pendingActionPolicies } from "./pending-action/policy";
import { projectPolicies } from "./project/policy";
import { portalProjectPolicies } from "./project/portal-policy";
import { reportPolicies } from "./report/policy";
import { searchPolicies } from "./search/policy";
import { securityHeaderPolicies } from "./security-headers/policy";
import { serviceCalendarPolicies } from "./service-calendar/policy";
import { serviceManagementPolicies } from "./service-management/policy";
import { slaPolicyPolicies } from "./sla-policy/policy";
import { taskPolicies } from "./task/policy";
import { taskRelationPolicies } from "./task-relation/policy";
import { teamPolicies } from "./team/policy";
import { terminologyPolicies } from "./terminology/policy";
import { timeEntryPolicies } from "./time-entry/policy";
import { timeTrackingPolicies } from "./time-tracking/policy";
import { userPolicies } from "./user/policy";
import { userPreferencePolicies } from "./user-preference/policy";
import { viewPolicies } from "./view/policy";
import { webhookPolicies } from "./webhook/policy";
import { webhookRotateAllPolicies } from "./webhook/rotate-all-policy";
import { webhookSecurityPosturePolicies } from "./webhook/security-posture-policy";
import { workItemPolicies } from "./work-item/policy";
import { workItemRelationPolicies } from "./work-item-relation/policy";
import { workflowPolicies } from "./workflow/policy";
import { workflowRulePolicies } from "./workflow-rule/policy";
import { workspacePolicies } from "./workspace/policy";

/**
 * Routes registered directly on the app rather than in a feature router.
 *
 * These are exactly the surfaces the OpenAPI document cannot see, which is why the coverage
 * test enumerates the router instead.
 */
export const platformPolicies = {
  // The better-auth mount. One handler; its endpoint set is the plugin list, rebuilt at
  // runtime from database configuration, so the router shows a wildcard where dozens of
  // endpoints live. The allowlist assertion in better-auth-plugin-list.test.ts is what
  // closes that gap — this entry only records that the mount is a deliberate delegation.
  "GET /api/auth/*": {
    delegated: "better-auth",
    reason:
      "better-auth owns authentication; its endpoint set is the approved plugin list",
  },
  "POST /api/auth/*": {
    delegated: "better-auth",
    reason:
      "better-auth owns authentication; its endpoint set is the approved plugin list",
  },
  "PUT /api/auth/*": {
    delegated: "better-auth",
    reason:
      "better-auth owns authentication; its endpoint set is the approved plugin list",
  },
  "PATCH /api/auth/*": {
    delegated: "better-auth",
    reason:
      "better-auth owns authentication; its endpoint set is the approved plugin list",
  },
  "DELETE /api/auth/*": {
    delegated: "better-auth",
    reason:
      "better-auth owns authentication; its endpoint set is the approved plugin list",
  },

  // SCIM is an explicitly delegated mount. Its middleware accepts only the dedicated
  // per-connection bearer and establishes a fixed connection/tenant context.
  "GET /scim/v2/ServiceProviderConfig": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "GET /scim/v2/ResourceTypes": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "GET /scim/v2/Schemas": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "GET /scim/v2/Users": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "GET /scim/v2/Users/{id}": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "POST /scim/v2/Users": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "PUT /scim/v2/Users/{id}": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "PATCH /scim/v2/Users/{id}": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "DELETE /scim/v2/Users/{id}": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "GET /scim/v2/Groups": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "GET /scim/v2/Groups/{id}": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "POST /scim/v2/Groups": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "PUT /scim/v2/Groups/{id}": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "PATCH /scim/v2/Groups/{id}": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },
  "DELETE /scim/v2/Groups/{id}": {
    delegated: "scim",
    reason: "SCIM bearer middleware authenticates the configured connection",
  },

  "GET /api/ws/portal/notification": {
    delegated: "websocket",
    reason:
      "customer-host/session-only websocket; exact customer Origin and current customer identity are checked, and only payload-free own notification invalidations are sent",
  },

  // The websocket surface. The upgrade handler authenticates the request itself before the
  // socket opens; there is no Hono response for a policy middleware to shape.
  "GET /api/ws": {
    delegated: "websocket",
    reason:
      "native subscription upgrade authenticates first and authorizes every topic against persisted reach",
  },
  "GET /api/ws/user": {
    delegated: "websocket",
    reason:
      "websocket upgrade; the handler authenticates the session before the socket opens",
  },
  "GET /api/ws/{projectId}": {
    delegated: "websocket",
    reason:
      "websocket upgrade; the handler authenticates the session before the socket opens, and requireLegacySocketProjectReach decides origin and project reach (#745)",
  },

  // The liveness probe. Returns a constant, reads nothing.
  "GET /api/health": {
    public: true,
    reason:
      "liveness probe for the container runtime and load balancer; returns a constant",
  },

  // Documented contract (docs/guide/install-and-deploy.md):
  // liveness touches no dependency so a database blip never restarts a healthy
  // container; readiness checks the database so the proxy stops routing to a pod
  // that can't actually serve a request.
  "GET /api/public/health/live": {
    public: true,
    reason: "liveness probe — process is up, touches no dependency",
  },
  "GET /api/public/health/ready": {
    public: true,
    reason: "readiness probe — checks database reachability",
  },

  // storage/filesystem.ts's local stand-in for a presigned S3 PUT: there is no browser
  // session to check because there is no browser involved in a S3-style direct-upload PUT.
  // The route's own short-lived, key-scoped HMAC token (derived from TASKDESK_AUTH_SECRET,
  // verified with a constant-time comparison — see writeUploadedObject) is the credential,
  // exactly the way holding a presigned S3 URL is the credential for the equivalent S3 PUT.
  // Registered above the auth guard in index.ts; unlike GET /api/asset/{id} (moved below the
  // guard in this same batch, see apps/api/src/asset/policy.ts), this route's authorization
  // genuinely does not depend on a session at all, so it stays public and above the guard.
  "PUT /api/storage/filesystem-upload": {
    public: true,
    reason:
      "no session applies to a direct-PUT upload; authorized instead by a short-lived, " +
      "key-scoped signed token in the query string, verified in writeUploadedObject",
  },

  // Issue #28 (attachments): the generic-key siblings of the task-image upload route
  // above. Same reasoning -- the signed, short-lived token (which also binds the size
  // ceiling on the upload side) is the credential, not a session; the real permission
  // check already ran on `POST /api/work-items/{key}/attachments/presign` (mints the
  // upload URL) and `GET /api/attachments/{id}` (mints the download URL) respectively.
  "PUT /api/storage/filesystem-attachment-upload": {
    public: true,
    reason:
      "no session applies to a direct-PUT upload; authorized instead by a short-lived, " +
      "key-and-size-scoped signed token in the query string",
  },
  "GET /api/storage/filesystem-download": {
    public: true,
    reason:
      "no session applies to a presigned-style download; authorized instead by a " +
      "short-lived, key-scoped signed token minted by GET /api/attachments/{id} after " +
      "its own policy check already ran",
  },
  // CP-19: portal-bound siblings, portal host only, for work-item and submission attachment
  // objects. Above the session guard like the two routes above (a direct PUT / redirect
  // target, no CSRF header); the handler itself requires the portal session's customer person
  // to equal the person the signed token binds, after the portal own_request / own_submission
  // route that minted it ran its own policy check.
  "PUT /api/storage/portal-attachment-upload": {
    public: true,
    reason:
      "a direct-PUT upload authorized by a short-lived signed token binding key, customer " +
      "person and size ceiling, checked against the portal session's person in the handler",
  },
  "GET /api/storage/portal-download": {
    public: true,
    reason:
      "a person-bound signed download that rechecks current portal reach before serving bytes",
  },

  // --- Issue #8 classification pass: inline routes in index.ts (below). GET /api/asset/{id}
  // is classified separately, in apps/api/src/asset/policy.ts, since it was moved below the
  // auth guard in this same batch and so is no longer one of this map's above-guard entries.

  // `GET /api/invitation/public/{id}` (index.ts ~line 372). Read-only preview of a pending
  // invitation for the recipient, who by definition has not signed in yet — that is the whole
  // point of a "public" invite-preview link. Registered above the guard; H2 permits public
  // here honestly because `getInvitationDetails` (apps/api/src/utils/
  // check-registration-allowed.ts) requires no credential and none is checked. The id is a
  // `createId()` cuid2 (apps/api/src/database/schema.ts's invitationTable) — collision-
  // resistant and non-sequential, not a guessable index — so the invitee email, workspace name
  // and inviter name the response includes are only reachable by whoever already holds the
  // exact invitation link (which was itself delivered to that same email address), the same
  // trust model as a password-reset link. An EXPIRED invitation still returns all three, so the
  // page can say "expired, ask <inviter>" (#257, owner decision 24 Nov 2026). The route is
  // rate-limited in the anonymous class.
  "GET /api/invitation/public/{id}": {
    public: true,
    reason:
      "invitation preview for a recipient who has not signed in yet; discloses invitee email, " +
      "workspace name and inviter name (also when expired, so the page can say who to ask) to " +
      "whoever holds the non-guessable cuid2 link, the same trust model as a password-reset " +
      "link; rate-limited in the anonymous class",
  },

  // `GET /api/auth/get-session` (index.ts ~line 378) and `GET /api/auth/device` (index.ts
  // ~line 691) are both explicit, OpenAPI-documented carve-outs of the same `/auth/*` mount
  // the two wildcard entries above already delegate — registered before the wildcard purely
  // so they get their own schema/description in the OpenAPI document, not because they run
  // different authorization logic. Both are genuinely unauthenticated-callable by design:
  // get-session is exactly what a caller with no session yet uses to find that out, and the
  // OAuth device-authorization flow this lane's `auth/device` participates in is defined to
  // work before the caller has signed in. `get-session` forwards to `auth.handler` with no
  // extra logic; `auth/device` redirects a top-level browser navigation to the web app's
  // device screen (no data disclosed beyond the request's own `user_code`/`ui` query
  // parameters echoed into the redirect URL) and otherwise forwards to `auth.handler` exactly
  // like get-session. Same delegated kind and reason as the wildcard above.
  "GET /api/auth/get-session": {
    delegated: "better-auth",
    reason:
      "better-auth's own session-introspection endpoint, carved out of the /auth/* wildcard " +
      "only for its OpenAPI documentation; same delegation as the wildcard entries above",
  },
  "GET /api/auth/device": {
    delegated: "better-auth",
    reason:
      "OAuth device-authorization flow, carved out of the /auth/* wildcard only for its " +
      "OpenAPI documentation; unauthenticated by definition (the caller has not signed in " +
      "yet) and otherwise forwards to auth.handler exactly like the wildcard entries above",
  },

  // `GET /api/user/avatar/{id}` (index.ts ~line 564) — download a user's avatar image by its
  // avatar id. Unlike GET /api/asset/{id}, the handler (`user/controllers/get-avatar.ts`)
  // calls no authorization function at all: it loads the avatar by id and serves the bytes,
  // full stop. `security: []` in its own OpenAPI route declaration and the response's
  // `Cache-Control: public, max-age=31536000, immutable` are both consistent with genuine,
  // deliberate public/CDN-cacheable design (an avatar `<img src>` cannot carry an
  // Authorization header). The id changes whenever the avatar is replaced
  // (getUserAvatar's own summary), so the immutable cache is safe.
  "GET /api/user/avatar/{id}": {
    public: true,
    reason:
      "user avatar image, served with a long-lived immutable cache for <img> embedding; " +
      "the handler performs no authorization check by design and the id changes on replace",
  },

  // `GET /api/openapi` (index.ts ~line 620). Serves this API's own OpenAPI 3.1 document — the
  // schema itself, not any tenant data. No credential is checked. Already named explicitly in
  // issue #8's own H2 section as pre-existing kaneo behaviour to be classified here.
  "GET /api/openapi": {
    public: true,
    reason:
      "serves the API's own OpenAPI document (schema only, no tenant data); pre-existing " +
      "kaneo behaviour, unauthenticated by design",
  },
} as const satisfies PolicyMap;

export const POLICY_SOURCES = [
  {
    name: "apps/api/src/policy-registry.ts (platform)",
    policies: platformPolicies,
  },
  {
    name: "apps/api/src/identity/home-realm-policy.ts",
    policies: homeRealmPolicies,
  },
  {
    name: "apps/api/src/identity/sign-in-connections-policy.ts",
    policies: agentSignInConnectionsPolicies,
  },
  { name: "apps/api/src/instance/policy.ts", policies: instancePolicies },
  { name: "apps/api/src/imports/policy.ts", policies: importPolicies },
  { name: "apps/api/src/project/policy.ts", policies: projectPolicies },
  {
    name: "apps/api/src/project/portal-policy.ts",
    policies: portalProjectPolicies,
  },
  { name: "apps/api/src/workspace/policy.ts", policies: workspacePolicies },
  { name: "apps/api/src/invitation/policy.ts", policies: invitationPolicies },
  { name: "apps/api/src/work-item/policy.ts", policies: workItemPolicies },
  {
    name: "apps/api/src/work-item-relation/policy.ts",
    policies: workItemRelationPolicies,
  },
  {
    name: "apps/api/src/service-management/policy.ts",
    policies: serviceManagementPolicies,
  },
  { name: "apps/api/src/time-entry/policy.ts", policies: timeEntryPolicies },
  {
    name: "apps/api/src/time-tracking/policy.ts",
    policies: timeTrackingPolicies,
  },
  {
    name: "apps/api/src/capabilities/policy.ts",
    policies: capabilitiesPolicies,
  },
  { name: "apps/api/src/task/policy.ts", policies: taskPolicies },
  { name: "apps/api/src/column/policy.ts", policies: columnPolicies },
  {
    name: "apps/api/src/task-relation/policy.ts",
    policies: taskRelationPolicies,
  },
  {
    name: "apps/api/src/workflow-rule/policy.ts",
    policies: workflowRulePolicies,
  },
  {
    name: "apps/api/src/external-link/policy.ts",
    policies: externalLinkPolicies,
  },
  { name: "apps/api/src/comment/policy.ts", policies: commentPolicies },
  { name: "apps/api/src/activity/policy.ts", policies: activityPolicies },
  { name: "apps/api/src/approval/policy.ts", policies: approvalPolicies },
  { name: "apps/api/src/intake/policy.ts", policies: intakePolicies },
  { name: "apps/api/src/terminology/policy.ts", policies: terminologyPolicies },
  {
    name: "apps/api/src/notification/portal-inbox-policy.ts",
    policies: portalNotificationPolicies,
  },
  {
    name: "apps/api/src/canned-response/policy.ts",
    policies: cannedResponsePolicies,
  },
  {
    name: "apps/api/src/announcement/policy.ts",
    policies: announcementPolicies,
  },
  {
    name: "apps/api/src/notification/policy.ts",
    policies: notificationPolicies,
  },
  {
    name: "apps/api/src/notification-provider/policy.ts",
    policies: notificationProviderPolicies,
  },
  {
    name: "apps/api/src/notification-preferences/policy.ts",
    policies: notificationPreferencesPolicies,
  },
  {
    name: "apps/api/src/notification/preference-handoff-policy.ts",
    policies: preferenceHandoffPolicies,
  },
  {
    name: "apps/api/src/notification/portal-canonical-preferences-policy.ts",
    policies: portalCanonicalPreferencesPolicies,
  },
  { name: "apps/api/src/search/policy.ts", policies: searchPolicies },
  { name: "apps/api/src/user/policy.ts", policies: userPolicies },
  {
    name: "apps/api/src/user-preference/policy.ts",
    policies: userPreferencePolicies,
  },
  {
    name: "apps/api/src/auth/factor-status-policy.ts",
    policies: factorStatusPolicies,
  },
  {
    name: "apps/api/src/pending-action/policy.ts",
    policies: pendingActionPolicies,
  },
  { name: "apps/api/src/oauth/policy.ts", policies: oauthPolicies },
  { name: "apps/api/src/mcp-oauth/policy.ts", policies: mcpOAuthPolicies },
  { name: "apps/api/src/config/policy.ts", policies: configPolicies },
  { name: "apps/api/src/audit/policy.ts", policies: auditPolicies },
  { name: "apps/api/src/label/policy.ts", policies: labelPolicies },
  {
    name: "apps/api/src/security-headers/policy.ts",
    policies: securityHeaderPolicies,
  },
  { name: "apps/api/src/asset/policy.ts", policies: assetPolicies },
  {
    name: "apps/api/src/service-calendar/policy.ts",
    policies: serviceCalendarPolicies,
  },
  {
    name: "apps/api/src/sla-policy/policy.ts",
    policies: slaPolicyPolicies,
  },
  { name: "apps/api/src/view/policy.ts", policies: viewPolicies },
  { name: "apps/api/src/attachment/policy.ts", policies: attachmentPolicies },
  { name: "apps/api/src/workflow/policy.ts", policies: workflowPolicies },
  { name: "apps/api/src/api-key/policy.ts", policies: apiKeyPolicies },
  {
    name: "apps/api/src/mcp-telemetry/policy.ts",
    policies: mcpTelemetryPolicies,
  },
  { name: "apps/api/src/me-identity/policy.ts", policies: meIdentityPolicies },
  {
    name: "apps/api/src/identity/account-link-policy.ts",
    policies: accountLinkPolicies,
  },
  {
    name: "apps/api/src/identity/connection-deletion-policy.ts",
    policies: identityConnectionDeletionPolicies,
  },
  {
    name: "apps/api/src/custom-field/policy.ts",
    policies: customFieldPolicies,
  },
  { name: "apps/api/src/team/policy.ts", policies: teamPolicies },
  { name: "apps/api/src/kb/policy.ts", policies: kbPolicies },
  { name: "apps/api/src/report/policy.ts", policies: reportPolicies },
  { name: "apps/api/src/webhook/policy.ts", policies: webhookPolicies },
  {
    name: "apps/api/src/webhook/security-posture-policy.ts",
    policies: webhookSecurityPosturePolicies,
  },
  {
    name: "apps/api/src/webhook/rotate-all-policy.ts",
    policies: webhookRotateAllPolicies,
  },
  { name: "apps/api/src/agile/policy.ts", policies: agilePolicies },
  { name: "apps/api/src/pages/policy.ts", policies: pagesPolicies },
  {
    name: "apps/api/src/customer-invitation/policy.ts",
    policies: customerInvitationPolicies,
  },
  {
    name: "apps/api/src/customer-organisation/policy.ts",
    policies: customerOrganisationPolicies,
  },
  { name: "apps/api/src/automation/policy.ts", policies: automationPolicies },
  {
    name: "apps/api/src/feature-flag/policy.ts",
    policies: featureFlagPolicies,
  },
];

/**
 * Built at module load, so an invalid entry among `POLICY_SOURCES` throws immediately — this
 * module's own validation is not deferred to the first request that happens to hit a bad
 * route.
 *
 * **Status, updated 2026-09-23 (#8 Slice 0).** `apps/api/src/index.ts` now imports
 * `policyRegistry` at module scope and reads it in `runStartupTasks()` (logging the loaded
 * policy count), so constructing this module is on the production boot path, not only the
 * permissions test suite's. An invalid entry among `POLICY_SOURCES` now throws
 * `PolicyRegistryError` before the real server ever calls `listen()`, per ADR 0010 §1. What
 * this slice does not yet do: no request is evaluated against a policy, and no middleware
 * consults `policyRegistry` on the request path — that is the remaining runtime-authorization
 * work tracked on issue #8.
 */
export const policyRegistry: PolicyRegistry =
  createPolicyRegistry(POLICY_SOURCES);

const historyRouteKey = "GET /api/audit";
export const settingsHistoryPolicyVariants: readonly Readonly<{
  entityType: SettingsHistoryEntityType;
  variantLabel: string;
  entry: RegistryEntry;
}>[] = Object.freeze(
  [
    ...Object.entries(settingsHistoryPolicies).map(([entityType, policy]) => ({
      entityType,
      policy,
      variantLabel:
        entityType === "automation"
          ? "automation:workspace"
          : entityType === "terminology_override"
            ? "terminology_override:workspace"
            : entityType,
    })),
    {
      entityType: "automation",
      policy: projectAutomationHistoryPolicy,
      variantLabel: "automation:project",
    },
    {
      entityType: "terminology_override",
      policy: instanceTerminologyHistoryPolicy,
      variantLabel: "terminology_override:instance",
    },
  ].map(({ entityType, policy, variantLabel }) => {
    const errors = validatePolicy(historyRouteKey, policy);
    if (errors.length) throw new Error(errors.join("; "));
    return Object.freeze({
      entityType: entityType as SettingsHistoryEntityType,
      variantLabel,
      entry: {
        routeKey: historyRouteKey,
        source: "apps/api/src/audit/policy.ts",
        kind: policyKind(policy),
        policy,
      },
    });
  }),
);

/** Select an already validated ordinary policy; unknown entity types have no fallback. */
export function selectSettingsHistoryPolicy(
  type: string,
  entityId?: string,
  scope?: unknown,
  evidence?: unknown,
): RegistryEntry | undefined {
  if (type === "terminology_override") {
    if (
      typeof entityId !== "string" ||
      !scope ||
      typeof scope !== "object" ||
      !evidence ||
      typeof evidence !== "object"
    )
      return undefined;
    const row = scope as Record<string, unknown>;
    const proof = evidence as Record<string, unknown>;
    if (row.type !== type || row.id !== entityId || row.projectId !== null)
      return undefined;
    if (row.workspaceId === null) {
      if (
        proof.workspaceId != null ||
        proof.projectId != null ||
        (proof.resource != null && proof.resource !== "instance")
      )
        return undefined;
      return settingsHistoryPolicyVariants.find(
        (variant) => variant.variantLabel === "terminology_override:instance",
      )?.entry;
    }
    if (
      typeof row.workspaceId !== "string" ||
      !row.workspaceId ||
      row.workspaceId !== proof.workspaceId ||
      proof.workspaceIdSource !== "row" ||
      proof.projectId != null ||
      (proof.resource != null && proof.resource !== "workspace")
    )
      return undefined;
    return settingsHistoryPolicyVariants.find(
      (variant) => variant.variantLabel === "terminology_override:workspace",
    )?.entry;
  }
  if (type === "automation") {
    if (
      typeof entityId !== "string" ||
      !entityId ||
      !scope ||
      typeof scope !== "object" ||
      !evidence ||
      typeof evidence !== "object"
    )
      return undefined;
    const row = scope as Record<string, unknown>;
    const proof = evidence as Record<string, unknown>;
    if (
      row.type !== "automation" ||
      row.id !== entityId ||
      typeof row.workspaceId !== "string" ||
      !row.workspaceId ||
      row.workspaceId !== proof.workspaceId ||
      proof.workspaceIdSource !== "row"
    )
      return undefined;
    const project = row.projectId;
    if (project === null) {
      if (
        proof.projectId != null ||
        (proof.resource != null && proof.resource !== "workspace")
      )
        return undefined;
      return settingsHistoryPolicyVariants.find(
        (variant) => variant.variantLabel === "automation:workspace",
      )?.entry;
    }
    if (
      typeof project !== "string" ||
      !project ||
      project !== proof.projectId ||
      proof.resource !== "project"
    )
      return undefined;
    return settingsHistoryPolicyVariants.find(
      (variant) => variant.variantLabel === "automation:project",
    )?.entry;
  }
  return settingsHistoryPolicyVariants.find(
    (variant) => variant.entityType === type,
  )?.entry;
}
