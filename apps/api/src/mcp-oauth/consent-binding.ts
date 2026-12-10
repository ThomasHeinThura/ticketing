import { createHash } from "node:crypto";
import {
  authorityFor,
  type Capability,
  capabilityTier,
  isCapability,
} from "@taskdesk/permissions";
import { inArray } from "drizzle-orm";
import { isReadCapability } from "../api-key/capability-set";
import db, { schema } from "../database";
import type { Executor } from "../database/executor";
import { resolveIdentity } from "../permissions/resolve-identity";

/** The route a write-consent step-up proof is bound to (PA-15 `mcp_oauth_write_consent`). */
export const MCP_OAUTH_WRITE_CONSENT_ROUTE =
  "POST /api/oauth/consent/{id}" as const;

export function canonicalConsentCapabilities(
  capabilities: readonly string[],
): string[] {
  return [...new Set(capabilities)].sort();
}

/** The hash an `oauth_step_up` row stores for a capability set (order and duplicates ignored). */
export function capabilitiesHash(capabilities: readonly string[]): string {
  return createHash("sha256")
    .update(canonicalConsentCapabilities(capabilities).join(","))
    .digest("base64url");
}

export type ConsentIdentity = {
  personId: string;
  held: ReadonlySet<Capability>;
  workspaceIds: string[];
};

/**
 * The workspace-tier capabilities this staff person holds right now: the union of what the
 * live evaluator grants in each workspace and project they hold a role in, plus any
 * instance-scope role, restricted to workspace tier (instance-tier capabilities are never
 * grantable). Null for anyone who is not an active staff member. Consent can never offer, or
 * accept, a capability outside this set, so a grant is bounded by the person's live role.
 */
export async function loadConsentIdentity(
  userId: string,
  executor: Executor = db,
): Promise<ConsentIdentity | null> {
  const identity = await resolveIdentity(
    { userId, credential: "session" },
    executor as never,
  );
  if (identity?.side !== "staff") return null;
  const held = new Set<Capability>();
  const workspaceIds = new Set<string>();
  const add = (set: Set<Capability>) => {
    for (const capability of set)
      if (capabilityTier(capability) === "workspace") held.add(capability);
  };
  const projectIds: string[] = [];
  for (const grant of identity.authority) {
    if (grant.scope === "workspace" && grant.scopeId) {
      workspaceIds.add(grant.scopeId);
      add(authorityFor(identity, "workspace", { workspaceId: grant.scopeId }));
    } else if (grant.scope === "project" && grant.scopeId) {
      projectIds.push(grant.scopeId);
      add(authorityFor(identity, "project", { projectId: grant.scopeId }));
    }
  }
  if (projectIds.length > 0) {
    const projectRows = await executor
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.projectTable)
      .where(inArray(schema.projectTable.id, projectIds));
    for (const row of projectRows) workspaceIds.add(row.workspaceId);
  }
  add(authorityFor(identity, "instance", { instance: true }));
  return { personId: identity.personId, held, workspaceIds: [...workspaceIds] };
}

export function allHeld(
  held: ReadonlySet<Capability>,
  capabilities: readonly string[],
): boolean {
  return capabilities.every(
    (name) => isCapability(name) && held.has(name as Capability),
  );
}

/** Used by the step-up authority check: may this user consent to this exact set right now. */
export async function mayConsentTo(
  userId: string,
  capabilities: readonly string[],
  executor: Executor = db,
): Promise<boolean> {
  const who = await loadConsentIdentity(userId, executor);
  return who !== null && allHeld(who.held, capabilities);
}

export function offeredCapabilities(held: ReadonlySet<Capability>) {
  const offered = [...held].sort();
  return {
    offered,
    defaults: offered.filter((name) => isReadCapability(name)),
  };
}
