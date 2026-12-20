import type { Context } from "hono";
import db from "../database";
import type { ApiKey } from "../openapi";
import {
  loadProjectAncestorIdsFor,
  loadProjectOwnerTeamIdFor,
} from "../project/hierarchy.repository";
import {
  hasProjectReadCapability,
  resolveCallerIdentity,
} from "../utils/has-project-reach";
import { isCustomerPrincipal } from "../utils/is-customer-principal";
import { apiKeyHasCapabilityScope } from "../utils/require-api-key-permission-scope";
import { resolveMembershipRole } from "../utils/workspace-member-roles";

/** Project authority for assignment decisions, including AS-2's caller-self branch. */
export async function resolveWorkItemProjectAuthority(
  c: Context,
  userId: string,
  workspaceId: string,
  projectId: string,
  workItemId?: string,
) {
  if (await isCustomerPrincipal(userId, workspaceId)) {
    return null;
  }
  const membership = await resolveMembershipRole(db, workspaceId, userId);
  if (!membership.ok) {
    return null;
  }
  const identity = await resolveCallerIdentity(c, userId);
  if (identity?.side !== "staff") {
    return null;
  }
  const apiKey = c.get("apiKey") as ApiKey | undefined;
  const [ancestorProjectIds, ownerTeamId] = await Promise.all([
    loadProjectAncestorIdsFor(c, db, identity, workspaceId, projectId),
    loadProjectOwnerTeamIdFor(db, identity, workspaceId, projectId),
  ]);
  const facts = {
    projectId,
    workspaceId,
    ancestorProjectIds,
    ownerTeamId,
    organisationId: null,
    ...(workItemId ? { workItemId } : {}),
  };
  return {
    identity,
    can: (capability: "work_item:assign" | "work_item:update") =>
      apiKeyHasCapabilityScope(apiKey, capability) &&
      hasProjectReadCapability(identity, capability, "work_item", facts),
  };
}
