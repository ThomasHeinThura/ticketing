import type { PolicyMap } from "@taskdesk/permissions";

/**
 * Workspace-managed customer organisations (docs/technical/permissions.md, D-D neighbour). A
 * workspace manager creates, edits and suspends the organisations their own workspace created
 * and no other workspace serves; every other organisation answers 404 (unreached) or 403
 * `managed_by_instance_admin` (reached but admin-only). Browser session only, never an API key,
 * MCP key or impersonation session. Delete, restore, domains, portal access, quota, catalogue and
 * identity stay under the `instance:admin` routes in `instance/policy.ts`.
 */
const manage = {
  capability: "organisation:manage",
  scope: "workspace",
  scopeSource: "request",
  reach: "required",
  sessionOnly: true,
} as const;

export const customerOrganisationPolicies = {
  "GET /api/workspace/{workspaceId}/customer-organisations/manage": manage,
  "POST /api/workspace/{workspaceId}/customer-organisations": manage,
  "PATCH /api/workspace/{workspaceId}/customer-organisations/{id}": manage,
  "POST /api/workspace/{workspaceId}/customer-organisations/{id}/suspend":
    manage,
  "POST /api/workspace/{workspaceId}/customer-organisations/{id}/unsuspend":
    manage,
} as const satisfies PolicyMap;
