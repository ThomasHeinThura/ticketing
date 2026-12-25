import { and, eq } from "drizzle-orm";
import db, { schema } from "../database";
import type { Executor, Transaction } from "../database/executor";
import { apiKeyExtensionTable } from "../database/schema";

export async function findMcpWorkspaceAccessWorkspace(
  tx: Transaction,
  workspaceId: string,
) {
  const [workspace] = await tx
    .select({ id: schema.workspaceTable.id, name: schema.workspaceTable.name })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, workspaceId))
    .limit(1);
  return workspace;
}

export async function findMcpWorkspaceAccessRequester(
  tx: Transaction,
  personId: string,
) {
  const [requester] = await tx
    .select({ userId: schema.personTable.userId, name: schema.userTable.name })
    .from(schema.personTable)
    .innerJoin(
      schema.userTable,
      eq(schema.userTable.id, schema.personTable.userId),
    )
    .where(eq(schema.personTable.id, personId))
    .limit(1);
  return requester;
}

export async function findMcpWorkspaceAccessOAuthGrant(
  tx: Transaction,
  input: {
    credentialId: string;
    requestedByPersonId: string;
    readOnly: boolean;
  },
) {
  const grantQuery = tx
    .select({
      keyOrigin: apiKeyExtensionTable.origin,
      keyGrantId: apiKeyExtensionTable.oauthGrantId,
      grantId: schema.oauthGrantTable.id,
      grantPersonId: schema.oauthGrantTable.personId,
      grantApiKeyId: schema.oauthGrantTable.apiKeyId,
      revokedAt: schema.oauthGrantTable.revokedAt,
      createdAt: schema.oauthGrantTable.createdAt,
      lastUsedAt: schema.oauthGrantTable.lastUsedAt,
      refreshIdleExpiresAt: schema.oauthGrantTable.refreshIdleExpiresAt,
      absoluteExpiresAt: schema.oauthGrantTable.absoluteExpiresAt,
    })
    .from(schema.apikeyTable)
    .innerJoin(
      apiKeyExtensionTable,
      eq(apiKeyExtensionTable.apikeyId, schema.apikeyTable.id),
    )
    .innerJoin(
      schema.oauthGrantTable,
      eq(schema.oauthGrantTable.id, apiKeyExtensionTable.oauthGrantId),
    )
    .where(
      and(
        eq(schema.apikeyTable.id, input.credentialId),
        eq(apiKeyExtensionTable.origin, "oauth"),
        eq(apiKeyExtensionTable.isMcp, true),
        eq(schema.oauthGrantTable.apiKeyId, input.credentialId),
        eq(schema.oauthGrantTable.personId, input.requestedByPersonId),
      ),
    );
  const [grant] = input.readOnly
    ? await grantQuery.limit(1)
    : await grantQuery
        .for("share", {
          of: schema.oauthGrantTable,
        })
        .limit(1);
  return grant;
}

export async function findMcpWorkspaceInvitationAction(
  input: { id: string; requesterPersonId: string },
  executor: Executor = db,
) {
  const [action] = await executor
    .select({
      state: schema.pendingActionTable.state,
      targetType: schema.pendingActionTable.targetType,
      routeKey: schema.pendingActionTable.routeKey,
    })
    .from(schema.pendingActionTable)
    .where(
      and(
        eq(schema.pendingActionTable.id, input.id),
        eq(
          schema.pendingActionTable.requestedByPersonId,
          input.requesterPersonId,
        ),
      ),
    )
    .limit(1);
  return action;
}
