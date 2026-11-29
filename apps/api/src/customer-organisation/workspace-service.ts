import { createId } from "@paralleldrive/cuid2";
import db from "../database";
import {
  createOrganisationInTransaction,
  DEFAULT_QUOTA,
  isOrganisationKeyConflict,
  type OrganisationActor,
  type OrganisationProfile,
  patchOrganisationProfile,
  updateOrganisationStatus,
} from "../instance/organisation-lifecycle";
import { readOrganisationManagerSettings } from "./settings.repository";
import {
  countOrganisationsCreatedBy,
  countRecentOrganisationCreates,
  lockWorkspaceOrganisationCreates,
} from "./workspace.repository";

/**
 * A workspace manager's entry points into the one organisation lifecycle (docs/technical/
 * permissions.md, D-D neighbour). This file only decides *whether* the workspace may act and
 * narrows *what* it may send; key, quota, catalogue, ETag, session revocation, grant retirement
 * and audit all run in `organisation-lifecycle.ts`, the same code the admin routes run.
 */

export type WorkspaceActor = Extract<OrganisationActor, { kind: "workspace" }>;

export type WorkspaceOrganisationFields = {
  name: string;
  key: string;
  defaultCustomerVisibility: "private" | "organisation";
};

/** Create limit per workspace: at most `max` creates inside `windowMinutes`. */
export const WORKSPACE_ORG_CREATE_LIMIT = {
  max: 5,
  windowMinutes: 10,
} as const;

export type CreateWorkspaceOrganisationResult =
  | { kind: "created"; profile: OrganisationProfile }
  | { kind: "disabled" }
  | { kind: "cap_reached" }
  | { kind: "rate_limited" }
  | { kind: "key_unavailable" };

export async function createWorkspaceOrganisation(input: {
  actor: WorkspaceActor;
  actorPersonId: string;
  body: WorkspaceOrganisationFields;
  traceId: string;
}): Promise<CreateWorkspaceOrganisationResult> {
  const { actor, actorPersonId, body, traceId } = input;
  try {
    return await db.transaction(async (tx) => {
      await lockWorkspaceOrganisationCreates(tx, actor.workspaceId);
      const settings = await readOrganisationManagerSettings(tx);
      if (!settings.mayCreate) return { kind: "disabled" as const };
      if (
        (await countOrganisationsCreatedBy(tx, actor.workspaceId)) >=
        settings.cap
      )
        return { kind: "cap_reached" as const };
      if (
        (await countRecentOrganisationCreates(
          tx,
          actor.workspaceId,
          WORKSPACE_ORG_CREATE_LIMIT.windowMinutes,
        )) >= WORKSPACE_ORG_CREATE_LIMIT.max
      )
        return { kind: "rate_limited" as const };
      // Portal access starts off and nothing is assigned: an admin activates the portal and
      // the catalogue. No domains, so the workspace never touches SSO routing.
      const created = await createOrganisationInTransaction(tx, {
        id: createId(),
        body: {
          name: body.name,
          key: body.key,
          emailDomains: [],
          portalAccess: false,
          defaultCustomerVisibility: body.defaultCustomerVisibility,
          quota: DEFAULT_QUOTA,
          projectDefaults: [],
          requestTypeIds: [],
        },
        actor,
        actorPersonId,
        identity: null,
        invitationRef: { value: null },
        traceId,
      });
      return { kind: "created" as const, profile: created.profile };
    });
  } catch (error) {
    if (isOrganisationKeyConflict(error))
      return { kind: "key_unavailable" as const };
    throw error;
  }
}

export async function patchWorkspaceOrganisation(input: {
  actor: WorkspaceActor;
  actorPersonId: string;
  id: string;
  body: Partial<WorkspaceOrganisationFields> & { expectedProfileEtag: string };
  traceId: string;
}) {
  const { actor, actorPersonId, id, body, traceId } = input;
  try {
    return await patchOrganisationProfile({
      id,
      // Only the three allowed fields reach the writer; it carries everything else over.
      body: {
        name: body.name,
        key: body.key,
        defaultCustomerVisibility: body.defaultCustomerVisibility,
        expectedProfileEtag: body.expectedProfileEtag,
      },
      actor,
      actorId: actorPersonId,
      traceId,
    });
  } catch (error) {
    if (isOrganisationKeyConflict(error))
      return { kind: "key_unavailable" as const };
    throw error;
  }
}

export function setWorkspaceOrganisationStatus(input: {
  actor: WorkspaceActor;
  id: string;
  action: "suspend" | "unsuspend";
  expectedProfileEtag: string;
  traceId: string;
}) {
  return updateOrganisationStatus(input);
}
