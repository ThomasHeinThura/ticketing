import type { PolicyMap } from "@taskdesk/permissions";

/**
 * Workspace-managed customer organisations (docs/technical/permissions.md, D-D neighbour). A
 * workspace manager creates, edits and suspends the organisations their own workspace created
 * and no other workspace serves; every other organisation answers 404 (unreached) or 403
 * `managed_by_instance_admin` (reached but admin-only). Browser session only, except for the approved remote OAuth MCP transport on the two
 * profile write routes; all other API keys and impersonation sessions remain refused. Delete, restore, domains, portal access, quota, catalogue and
 * identity stay under the `instance:admin` routes in `instance/policy.ts`.
 *
 * The two profile write routes carry the locked 22 Dec 2026 Option A exception for a
 * remote OAuth MCP transport call. The manage list and both status transitions do not:
 * they remain browser-session-only.
 */
const manage = {
  capability: "organisation:manage",
  scope: "workspace",
  scopeSource: "request",
  reach: "required",
  sessionOnly: true,
} as const;

const manageWithRemoteMcpOAuth = {
  ...manage,
  allowRemoteMcpOAuth: true,
} as const;

export const customerOrganisationPolicies = {
  "GET /api/workspace/{workspaceId}/customer-organisations/manage": manage,
  "POST /api/workspace/{workspaceId}/customer-organisations":
    manageWithRemoteMcpOAuth,
  "PATCH /api/workspace/{workspaceId}/customer-organisations/{id}":
    manageWithRemoteMcpOAuth,
  "POST /api/workspace/{workspaceId}/customer-organisations/{id}/suspend":
    manage,
  "POST /api/workspace/{workspaceId}/customer-organisations/{id}/unsuspend":
    manage,
} as const satisfies PolicyMap;
