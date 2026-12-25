import { timingSafeEqual } from "node:crypto";
import type { JsonValue } from "@taskdesk/domain";
import { and, asc, count, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";
import { appendAuditLog } from "../audit/audit-writer";
import db, { schema } from "../database";
import type { Executor } from "../database/executor";
import { resolveEligibleSsoStepUpIdentity } from "../identity/oidc-step-up";
import { dbClockUtc, dbNowUtc } from "../utils/db-time";
import type { StepUpSpender } from "./step-up-spend";
import { isFreshSignedStepUpTimestamp } from "./step-up-sso";

export type StepUpExecutor = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

export type PendingActionStepUpAdmission = {
  action: string;
  targetType: string;
  confirmation: string;
  routeKey: string;
};

export type VerifiedStepUpAuthentication =
  | "password"
  | "totp"
  | "backup_code"
  | {
      authMethod:
        | "password"
        | "totp"
        | "backup_code"
        | "sso_prompt_login"
        | "email_otp";
      authenticatedAt?: Date;
      revalidate: (executor: StepUpExecutor) => Promise<boolean>;
    };

export async function getAuthUserLocale(email: string) {
  return await db
    .select({ locale: schema.userTable.locale })
    .from(schema.userTable)
    .where(eq(schema.userTable.email, email))
    .limit(1);
}

export async function countAuthUsers() {
  return await db.select({ value: count() }).from(schema.userTable);
}

export async function countAuthUsersForExecutor(
  executor: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0],
) {
  return await executor.select({ value: count() }).from(schema.userTable);
}

export async function getSetupCompletionMarker(
  executor: typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0],
) {
  return await executor
    .select({ setupCompletedAt: schema.instanceSettingTable.setupCompletedAt })
    .from(schema.instanceSettingTable)
    .where(eq(schema.instanceSettingTable.id, "singleton"))
    .limit(1);
}

export async function isPendingFirstAdministrator(
  userId: string,
  executor: typeof db | StepUpExecutor = db,
): Promise<boolean> {
  const [setting] = await getSetupCompletionMarker(executor);
  if (setting?.setupCompletedAt) return false;
  const [user] = await executor
    .select({ role: schema.userTable.role })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, userId))
    .limit(1);
  return user?.role === "admin";
}

/** Any agent session remains restricted while first-user setup is incomplete. */
export async function isIncompleteBootstrapSession(
  userId: string,
  executor: typeof db | StepUpExecutor = db,
): Promise<boolean> {
  const [setting] = await getSetupCompletionMarker(executor);
  if (setting?.setupCompletedAt) return false;
  const [user] = await executor
    .select({ id: schema.userTable.id })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, userId))
    .limit(1);
  return Boolean(user);
}

export async function lockFirstUserPromotion(
  executor: StepUpExecutor,
): Promise<void> {
  await executor.execute(sql`SELECT pg_advisory_xact_lock(2026)`);
}

export async function promoteFirstAuthUser(
  executor: StepUpExecutor,
  userId: string,
): Promise<void> {
  await executor
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, userId));
}

export async function completeFirstUserSetup(
  executor: StepUpExecutor,
): Promise<void> {
  await executor
    .insert(schema.instanceSettingTable)
    .values({
      id: "singleton",
      setupCompletedAt: new Date(),
      setupTokenHash: null,
      setupTokenExpiresAt: null,
    })
    .onConflictDoUpdate({
      target: schema.instanceSettingTable.id,
      set: {
        setupCompletedAt: new Date(),
        setupTokenHash: null,
        setupTokenExpiresAt: null,
        updatedAt: new Date(),
      },
      where: isNull(schema.instanceSettingTable.setupCompletedAt),
    });
}

/** Complete only the admitted first administrator after a verified local TOTP. */
export async function finalizeVerifiedFirstUserSetup(
  executor: StepUpExecutor,
  userId: string,
): Promise<void> {
  await lockFirstUserPromotion(executor);
  const [setting] = await getSetupCompletionMarker(executor);
  if (setting?.setupCompletedAt) return;

  const users = await executor
    .select({
      id: schema.userTable.id,
      role: schema.userTable.role,
      enabled: schema.userTable.twoFactorEnabled,
    })
    .from(schema.userTable);
  if (users.length !== 1 || users[0]?.role !== "admin") {
    throw new Error("Pending first administrator is not the sole user");
  }
  if (users[0].id !== userId || users[0].enabled !== true) {
    throw new Error("Pending administrator is not the verified user");
  }
  const [person] = await executor
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(
      and(
        eq(schema.personTable.userId, userId),
        eq(schema.personTable.side, "staff"),
        eq(schema.personTable.active, true),
      ),
    )
    .limit(1);
  const [factor] = await executor
    .select({ id: schema.twoFactorTable.id })
    .from(schema.twoFactorTable)
    .where(
      and(
        eq(schema.twoFactorTable.userId, userId),
        eq(schema.twoFactorTable.verified, true),
      ),
    )
    .limit(1);
  if (!person || !factor) {
    throw new Error(
      "First administrator has no active staff identity or verified TOTP",
    );
  }
  await completeFirstUserSetup(executor);
}

export async function getFirstUserWorkspaceMembership(userId: string) {
  return await db
    .select({ workspaceId: schema.workspaceUserTable.workspaceId })
    .from(schema.workspaceUserTable)
    .innerJoin(
      schema.workspaceTable,
      eq(schema.workspaceTable.id, schema.workspaceUserTable.workspaceId),
    )
    .where(
      and(
        eq(schema.workspaceUserTable.userId, userId),
        isNull(schema.workspaceTable.deletedAt),
      ),
    )
    .orderBy(
      asc(schema.workspaceUserTable.joinedAt),
      asc(schema.workspaceTable.id),
    )
    .limit(1);
}

export async function getFirstActiveUserWorkspaceMembership(
  userId: string,
  preferredWorkspaceIds?: readonly string[],
): Promise<string | null> {
  const rows = await db
    .select({ workspaceId: schema.workspaceUserTable.workspaceId })
    .from(schema.workspaceUserTable)
    .innerJoin(
      schema.workspaceTable,
      eq(schema.workspaceTable.id, schema.workspaceUserTable.workspaceId),
    )
    .where(
      and(
        eq(schema.workspaceUserTable.userId, userId),
        isNull(schema.workspaceTable.deletedAt),
      ),
    )
    .orderBy(
      asc(schema.workspaceUserTable.joinedAt),
      asc(schema.workspaceTable.id),
    );
  if (!rows.length) return null;
  if (preferredWorkspaceIds?.length) {
    const activeSet = new Set(rows.map((row) => row.workspaceId));
    const preferred = preferredWorkspaceIds.find((id) => activeSet.has(id));
    if (preferred) return preferred;
  }
  return rows[0]?.workspaceId ?? null;
}

export async function updateSessionPortal(
  executor: Executor,
  sessionId: string,
  portal: "agent" | "customer",
): Promise<void> {
  await executor
    .update(schema.sessionTable)
    .set({ portal })
    .where(eq(schema.sessionTable.id, sessionId));
}

export async function updateSessionActiveOrganizationId(
  executor: Executor,
  sessionId: string,
  activeOrganizationId: string,
): Promise<void> {
  await executor
    .update(schema.sessionTable)
    .set({ activeOrganizationId })
    .where(eq(schema.sessionTable.id, sessionId));
}

export async function getSessionCreatedAt(sessionId: string, userId: string) {
  const [session] = await db
    .select({ createdAt: schema.sessionTable.createdAt })
    .from(schema.sessionTable)
    .where(
      and(
        eq(schema.sessionTable.id, sessionId),
        eq(schema.sessionTable.userId, userId),
      ),
    )
    .limit(1);
  return session?.createdAt;
}

export async function getActiveSessionForStepUp(
  sessionId: string,
  userId: string,
  now: Date,
  portal: "agent" | "customer" = "agent",
  executor: typeof db | StepUpExecutor = db,
) {
  return await executor
    .select({ id: schema.sessionTable.id })
    .from(schema.sessionTable)
    .where(
      and(
        eq(schema.sessionTable.id, sessionId),
        eq(schema.sessionTable.userId, userId),
        eq(schema.sessionTable.portal, portal),
        gt(schema.sessionTable.expiresAt, now),
      ),
    )
    .limit(1);
}

export async function getPendingActionForStepUp(
  actionId: string,
  personId: string,
  now: Date,
  executor: typeof db | StepUpExecutor = db,
) {
  return await executor
    .select({
      action: schema.pendingActionTable.action,
      targetType: schema.pendingActionTable.targetType,
      confirmation: schema.pendingActionTable.confirmationRequired,
      routeKey: schema.pendingActionTable.routeKey,
    })
    .from(schema.pendingActionTable)
    .where(
      and(
        eq(schema.pendingActionTable.id, actionId),
        eq(schema.pendingActionTable.requestedByPersonId, personId),
        eq(schema.pendingActionTable.state, "pending"),
        gt(schema.pendingActionTable.expiresAt, now),
      ),
    )
    .limit(1);
}

export async function getUserFactorEnabled(userId: string) {
  return await db
    .select({ enabled: schema.userTable.twoFactorEnabled })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, userId))
    .limit(1);
}

export async function getActiveLocalFactorIdentity(
  userId: string,
  executor: typeof db | StepUpExecutor = db,
) {
  return await executor
    .select({
      id: schema.personTable.id,
      side: schema.personTable.side,
      active: schema.personTable.active,
      enabled: schema.userTable.twoFactorEnabled,
    })
    .from(schema.personTable)
    .innerJoin(
      schema.userTable,
      eq(schema.personTable.userId, schema.userTable.id),
    )
    .where(
      and(
        eq(schema.personTable.userId, userId),
        eq(schema.personTable.active, true),
      ),
    )
    .limit(1);
}

export async function getInactiveLocalFactorIdentity(
  userId: string,
  executor: typeof db | StepUpExecutor = db,
) {
  return await executor
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(
      and(
        eq(schema.personTable.userId, userId),
        eq(schema.personTable.active, false),
      ),
    )
    .limit(1);
}

export async function getLocalFactorPolicySetting(
  executor: typeof db | StepUpExecutor = db,
) {
  return await executor
    .select({
      policy: schema.instanceSettingTable.localFactorPolicy,
      setupCompletedAt: schema.instanceSettingTable.setupCompletedAt,
    })
    .from(schema.instanceSettingTable)
    .where(eq(schema.instanceSettingTable.id, "singleton"))
    .limit(1);
}

export async function getLocalFactorMembershipRoles(
  personId: string,
  executor: typeof db | StepUpExecutor = db,
) {
  return await executor
    .select({ roleId: schema.membershipTable.roleId })
    .from(schema.membershipTable)
    .innerJoin(
      schema.roleTable,
      eq(schema.membershipTable.roleId, schema.roleTable.id),
    )
    .where(eq(schema.membershipTable.personId, personId));
}

export async function getConfiguredLocalFactorRole(
  roleId: string,
  executor: typeof db | StepUpExecutor = db,
) {
  return await executor
    .select({ id: schema.roleTable.id })
    .from(schema.roleTable)
    .where(eq(schema.roleTable.id, roleId))
    .limit(1);
}

export async function isCurrentInstanceAdminForStepUp(
  userId: string,
  executor: typeof db | StepUpExecutor = db,
) {
  const [admin] = await executor
    .select({ id: schema.userTable.id })
    .from(schema.userTable)
    .innerJoin(
      schema.personTable,
      and(
        eq(schema.personTable.userId, schema.userTable.id),
        eq(schema.personTable.side, "staff"),
        eq(schema.personTable.active, true),
      ),
    )
    .where(
      and(eq(schema.userTable.id, userId), eq(schema.userTable.role, "admin")),
    )
    .limit(1);
  return admin !== undefined;
}

export async function getUserId(userId: string) {
  return await db
    .select({ id: schema.userTable.id })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, userId))
    .limit(1);
}

/** True when a person link or an API key still references the user row. */
export async function userHasLinkedData(userId: string): Promise<boolean> {
  const [person] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId))
    .limit(1);
  if (person) return true;
  const [key] = await db
    .select({ id: schema.apikeyTable.id })
    .from(schema.apikeyTable)
    .where(eq(schema.apikeyTable.userId, userId))
    .limit(1);
  return Boolean(key);
}

export async function hasCustomerSidePerson(userId: string): Promise<boolean> {
  const [person] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(
      and(
        eq(schema.personTable.userId, userId),
        eq(schema.personTable.side, "customer"),
      ),
    )
    .limit(1);
  return Boolean(person);
}

export async function getScimConnectionDetails(connectionId: string) {
  return await db
    .select({
      version: schema.identityConnectionTable.configVersion,
      childId: schema.scimConnectionTable.identityConnectionId,
    })
    .from(schema.identityConnectionTable)
    .innerJoin(
      schema.scimConnectionTable,
      eq(
        schema.scimConnectionTable.identityConnectionId,
        schema.identityConnectionTable.id,
      ),
    )
    .where(eq(schema.identityConnectionTable.id, connectionId))
    .limit(1);
}

export async function getScimConfigVersion(connectionId: string) {
  return await db
    .select({ version: schema.identityConnectionTable.configVersion })
    .from(schema.identityConnectionTable)
    .innerJoin(
      schema.scimConnectionTable,
      eq(
        schema.scimConnectionTable.identityConnectionId,
        schema.identityConnectionTable.id,
      ),
    )
    .where(eq(schema.identityConnectionTable.id, connectionId))
    .limit(1);
}

export async function getIdentityConfigVersion(connectionId: string) {
  return await db
    .select({ version: schema.identityConnectionTable.configVersion })
    .from(schema.identityConnectionTable)
    .where(eq(schema.identityConnectionTable.id, connectionId))
    .limit(1);
}

export async function getPasswordCredential(
  userId: string,
  executor: typeof db | StepUpExecutor = db,
) {
  return await executor
    .select({ password: schema.accountTable.password })
    .from(schema.accountTable)
    .where(
      and(
        eq(schema.accountTable.userId, userId),
        eq(schema.accountTable.providerId, "credential"),
      ),
    )
    .limit(1);
}

export async function createPendingActionChallengeRecord(
  executor: StepUpExecutor,
  input: {
    id: string;
    personId: string;
    sessionId: string;
    pendingActionId: string;
    nonceHash: Buffer;
    limit: number;
    onLimit: () => never;
  },
): Promise<Date | null> {
  const [action] = await executor
    .select({
      id: schema.pendingActionTable.id,
      confirmation: schema.pendingActionTable.confirmationRequired,
    })
    .from(schema.pendingActionTable)
    .where(
      and(
        eq(schema.pendingActionTable.id, input.pendingActionId),
        eq(schema.pendingActionTable.requestedByPersonId, input.personId),
        eq(schema.pendingActionTable.state, "pending"),
        gt(schema.pendingActionTable.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .for("update")
    .limit(1);
  if (!action?.confirmation.endsWith("_step_up")) return null;

  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${input.sessionId}), hashtext(${input.pendingActionId}))`,
  );
  const [recent] = await executor
    .select({ value: count() })
    .from(schema.stepUpConfirmationTable)
    .where(
      and(
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "pending_action"),
        eq(
          schema.stepUpConfirmationTable.pendingActionId,
          input.pendingActionId,
        ),
        gt(
          schema.stepUpConfirmationTable.createdAt,
          sql`now() - interval '15 minutes'`,
        ),
      ),
    );
  if ((recent?.value ?? 0) >= input.limit) input.onLimit();

  await executor
    .update(schema.stepUpConfirmationTable)
    .set({ challengeExpiresAt: sql`now()` })
    .where(
      and(
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "pending_action"),
        eq(
          schema.stepUpConfirmationTable.pendingActionId,
          input.pendingActionId,
        ),
        eq(schema.stepUpConfirmationTable.state, "challenge"),
        gt(
          schema.stepUpConfirmationTable.challengeExpiresAt,
          sql`clock_timestamp()`,
        ),
      ),
    );
  await executor
    .update(schema.stepUpConfirmationTable)
    .set({ tokenExpiresAt: sql`now()` })
    .where(
      and(
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "pending_action"),
        eq(
          schema.stepUpConfirmationTable.pendingActionId,
          input.pendingActionId,
        ),
        eq(schema.stepUpConfirmationTable.state, "issued"),
        gt(schema.stepUpConfirmationTable.tokenExpiresAt, sql`now()`),
      ),
    );

  const clock = await executor.execute<{ challenge_expires_at: string }>(
    sql`SELECT (now() + interval '5 minutes')::text AS challenge_expires_at`,
  );
  const clockRow = clock.rows[0];
  if (!clockRow) throw new Error("Database time is unavailable");
  const expiresAt = new Date(clockRow.challenge_expires_at);
  await executor.insert(schema.stepUpConfirmationTable).values({
    id: input.id,
    personId: input.personId,
    sessionId: input.sessionId,
    bindingKind: "pending_action",
    pendingActionId: input.pendingActionId,
    operationKey: null,
    routeKey: null,
    expectedVersion: null,
    bodyHash: null,
    challengeNonceHash: input.nonceHash,
    state: "challenge",
    challengeExpiresAt: expiresAt,
  });
  return expiresAt;
}

export async function countRecentOperationChallenges(
  executor: StepUpExecutor,
  personId: string,
  sessionId: string,
  operation: string,
) {
  return await executor
    .select({ value: count() })
    .from(schema.stepUpConfirmationTable)
    .where(
      and(
        eq(schema.stepUpConfirmationTable.personId, personId),
        eq(schema.stepUpConfirmationTable.sessionId, sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "operation"),
        eq(schema.stepUpConfirmationTable.operationKey, operation),
        gt(
          schema.stepUpConfirmationTable.createdAt,
          sql`now() - interval '15 minutes'`,
        ),
      ),
    );
}

export async function consumePendingActionProofRecord(
  executor: StepUpExecutor,
  input: {
    tokenHash: Buffer;
    personId: string;
    sessionId: string;
    pendingActionId: string;
    isAuthMethodAllowed: (authMethod: string) => boolean;
  },
): Promise<{ id: string; authMethod: string } | null> {
  const [proof] = await executor
    .select({
      id: schema.stepUpConfirmationTable.id,
      authMethod: schema.stepUpConfirmationTable.authMethod,
      authenticatedAt: schema.stepUpConfirmationTable.authenticatedAt,
      createdAt: schema.stepUpConfirmationTable.createdAt,
      challengeExpiresAt: schema.stepUpConfirmationTable.challengeExpiresAt,
    })
    .from(schema.stepUpConfirmationTable)
    .where(
      and(
        eq(schema.stepUpConfirmationTable.tokenHash, input.tokenHash),
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "pending_action"),
        eq(
          schema.stepUpConfirmationTable.pendingActionId,
          input.pendingActionId,
        ),
        eq(schema.stepUpConfirmationTable.state, "issued"),
        gt(schema.stepUpConfirmationTable.tokenExpiresAt, sql`now()`),
      ),
    )
    .for("update")
    .limit(1);
  if (!proof) return null;
  if (!proof.authMethod || !input.isAuthMethodAllowed(proof.authMethod))
    return null;
  if (
    proof.authMethod === "sso_prompt_login" &&
    !(await revalidateSsoStepUpProofRecord(executor, {
      id: proof.id,
      personId: input.personId,
      sessionId: input.sessionId,
      authenticatedAt: proof.authenticatedAt,
      challengeCreatedAt: proof.createdAt,
      challengeExpiresAt: proof.challengeExpiresAt,
    }))
  )
    return null;

  const consumed = await executor
    .update(schema.stepUpConfirmationTable)
    .set({ state: "consumed", consumedAt: sql`now()` })
    .where(
      and(
        eq(schema.stepUpConfirmationTable.id, proof.id),
        eq(schema.stepUpConfirmationTable.state, "issued"),
        gt(schema.stepUpConfirmationTable.tokenExpiresAt, sql`now()`),
      ),
    )
    .returning({ id: schema.stepUpConfirmationTable.id });
  return consumed.length === 1
    ? { id: proof.id, authMethod: proof.authMethod }
    : null;
}

export async function issuePendingActionTokenRecord(
  executor: StepUpExecutor,
  input: {
    id: string;
    personId: string;
    sessionId: string;
    userId: string;
    pendingActionId: string;
    nonceHash: Buffer;
    tokenHash: Buffer;
    expectedPendingAction?: PendingActionStepUpAdmission;
    verifyAuthentication: (
      executor: StepUpExecutor,
    ) => Promise<VerifiedStepUpAuthentication | null>;
    finalize: <T>(
      callback: (executor: StepUpExecutor) => Promise<T>,
    ) => Promise<T | null>;
  },
): Promise<{
  authMethod:
    | "password"
    | "totp"
    | "backup_code"
    | "sso_prompt_login"
    | "email_otp";
  tokenExpiresAt: Date;
} | null> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${input.sessionId}), hashtext(${input.pendingActionId}))`,
  );
  const [activeSession] = await lockActiveStepUpSession(
    executor,
    input.sessionId,
    input.userId,
  );
  if (!activeSession) return null;

  const [action] = await executor
    .select({
      id: schema.pendingActionTable.id,
      action: schema.pendingActionTable.action,
      targetType: schema.pendingActionTable.targetType,
      confirmation: schema.pendingActionTable.confirmationRequired,
      routeKey: schema.pendingActionTable.routeKey,
    })
    .from(schema.pendingActionTable)
    .where(
      and(
        eq(schema.pendingActionTable.id, input.pendingActionId),
        eq(schema.pendingActionTable.requestedByPersonId, input.personId),
        eq(schema.pendingActionTable.state, "pending"),
        gt(schema.pendingActionTable.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .for("update")
    .limit(1);
  if (!action) return null;
  if (
    input.expectedPendingAction &&
    (action.action !== input.expectedPendingAction.action ||
      action.targetType !== input.expectedPendingAction.targetType ||
      action.confirmation !== input.expectedPendingAction.confirmation ||
      action.routeKey !== input.expectedPendingAction.routeKey)
  ) {
    return null;
  }

  const [challenge] = await executor
    .select()
    .from(schema.stepUpConfirmationTable)
    .where(
      and(
        eq(schema.stepUpConfirmationTable.id, input.id),
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "pending_action"),
        eq(
          schema.stepUpConfirmationTable.pendingActionId,
          input.pendingActionId,
        ),
        eq(schema.stepUpConfirmationTable.state, "challenge"),
        gt(
          schema.stepUpConfirmationTable.challengeExpiresAt,
          sql`clock_timestamp()`,
        ),
      ),
    )
    .for("update")
    .limit(1);
  if (!challenge) return null;

  if (!timingSafeEqual(challenge.challengeNonceHash, input.nonceHash)) {
    await executor
      .update(schema.stepUpConfirmationTable)
      .set({ challengeExpiresAt: sql`now()` })
      .where(
        and(
          eq(schema.stepUpConfirmationTable.id, input.id),
          eq(schema.stepUpConfirmationTable.state, "challenge"),
        ),
      );
    return null;
  }

  const verification = await input.verifyAuthentication(executor);
  if (!verification) {
    await executor
      .update(schema.stepUpConfirmationTable)
      .set({ challengeExpiresAt: sql`now()` })
      .where(
        and(
          eq(schema.stepUpConfirmationTable.id, input.id),
          eq(schema.stepUpConfirmationTable.state, "challenge"),
        ),
      );
    return null;
  }
  const authMethod =
    typeof verification === "string" ? verification : verification.authMethod;
  const authenticatedAt =
    typeof verification === "string" ? undefined : verification.authenticatedAt;

  const finalized = await input.finalize(async (finalExecutor) => {
    const [currentSession] = await lockActiveStepUpSession(
      finalExecutor,
      input.sessionId,
      input.userId,
    );
    if (!currentSession) return null;
    const [currentAction] = await finalExecutor
      .select({
        id: schema.pendingActionTable.id,
        action: schema.pendingActionTable.action,
        targetType: schema.pendingActionTable.targetType,
        confirmation: schema.pendingActionTable.confirmationRequired,
        routeKey: schema.pendingActionTable.routeKey,
      })
      .from(schema.pendingActionTable)
      .where(
        and(
          eq(schema.pendingActionTable.id, input.pendingActionId),
          eq(schema.pendingActionTable.requestedByPersonId, input.personId),
          eq(schema.pendingActionTable.state, "pending"),
          gt(schema.pendingActionTable.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .for("update")
      .limit(1);
    if (!currentAction) return null;
    if (
      input.expectedPendingAction &&
      (currentAction.action !== input.expectedPendingAction.action ||
        currentAction.targetType !== input.expectedPendingAction.targetType ||
        currentAction.confirmation !==
          input.expectedPendingAction.confirmation ||
        currentAction.routeKey !== input.expectedPendingAction.routeKey)
    ) {
      return null;
    }
    const [currentChallenge] = await finalExecutor
      .select()
      .from(schema.stepUpConfirmationTable)
      .where(
        and(
          eq(schema.stepUpConfirmationTable.id, input.id),
          eq(schema.stepUpConfirmationTable.personId, input.personId),
          eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
          eq(schema.stepUpConfirmationTable.bindingKind, "pending_action"),
          eq(
            schema.stepUpConfirmationTable.pendingActionId,
            input.pendingActionId,
          ),
          eq(schema.stepUpConfirmationTable.state, "challenge"),
          gt(
            schema.stepUpConfirmationTable.challengeExpiresAt,
            sql`clock_timestamp()`,
          ),
        ),
      )
      .for("update")
      .limit(1);
    if (
      !currentChallenge?.challengeNonceHash ||
      !timingSafeEqual(currentChallenge.challengeNonceHash, input.nonceHash)
    ) {
      return null;
    }
    if (
      typeof verification !== "string" &&
      !(await verification.revalidate(finalExecutor))
    ) {
      await finalExecutor
        .update(schema.stepUpConfirmationTable)
        .set({ challengeExpiresAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.stepUpConfirmationTable.id, input.id),
            eq(schema.stepUpConfirmationTable.state, "challenge"),
          ),
        );
      return null;
    }
    const clock = await finalExecutor.execute<{
      issued_at: string;
      token_expires_at: string;
    }>(
      sql`SELECT clock_timestamp()::text AS issued_at, (clock_timestamp() + interval '5 minutes')::text AS token_expires_at`,
    );
    const clockRow = clock.rows[0];
    if (!clockRow) throw new Error("Database time is unavailable");
    const issuedAt = new Date(clockRow.issued_at);
    const tokenExpiresAt = new Date(clockRow.token_expires_at);
    const updated = await finalExecutor
      .update(schema.stepUpConfirmationTable)
      .set({
        state: "issued",
        tokenHash: input.tokenHash,
        authMethod,
        authenticatedAt: authenticatedAt ?? issuedAt,
        issuedAt,
        tokenExpiresAt,
      })
      .where(
        and(
          eq(schema.stepUpConfirmationTable.id, input.id),
          eq(schema.stepUpConfirmationTable.state, "challenge"),
          gt(
            schema.stepUpConfirmationTable.challengeExpiresAt,
            sql`clock_timestamp()`,
          ),
        ),
      )
      .returning({ id: schema.stepUpConfirmationTable.id });
    if (updated.length === 1 && authMethod === "sso_prompt_login") {
      await finalExecutor
        .update(schema.verificationTable)
        .set({ expiresAt: tokenExpiresAt })
        .where(
          eq(
            schema.verificationTable.identifier,
            `step-up-oidc-verified:${input.id}`,
          ),
        );
    }
    return updated.length === 1 ? { authMethod, tokenExpiresAt } : null;
  });
  if (finalized === null) {
    // Proof attempts are one-shot even when a recovered mint savepoint failed.
    // This write uses the admitted outer executor after that savepoint rolled back.
    await executor
      .update(schema.stepUpConfirmationTable)
      .set({ challengeExpiresAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.stepUpConfirmationTable.id, input.id),
          eq(schema.stepUpConfirmationTable.state, "challenge"),
        ),
      );
  }
  return finalized;
}

export async function lockOperationProof(
  executor: StepUpExecutor,
  input: {
    tokenHash: Buffer;
    personId: string;
    sessionId: string;
    operation: string;
    route: string;
    version: number;
  },
) {
  return await executor
    .select()
    .from(schema.stepUpConfirmationTable)
    .where(
      and(
        eq(schema.stepUpConfirmationTable.tokenHash, input.tokenHash),
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "operation"),
        eq(schema.stepUpConfirmationTable.operationKey, input.operation),
        eq(schema.stepUpConfirmationTable.routeKey, input.route),
        eq(schema.stepUpConfirmationTable.expectedVersion, input.version),
        eq(schema.stepUpConfirmationTable.state, "issued"),
        gt(
          schema.stepUpConfirmationTable.tokenExpiresAt,
          sql`clock_timestamp()`,
        ),
      ),
    )
    .for("update")
    .limit(1);
}

export async function lockActiveStepUpSession(
  executor: StepUpExecutor,
  sessionId: string,
  userId: string,
  portal: "agent" | "customer" = "agent",
) {
  return await executor
    .select({ id: schema.sessionTable.id })
    .from(schema.sessionTable)
    .where(
      and(
        eq(schema.sessionTable.id, sessionId),
        eq(schema.sessionTable.userId, userId),
        eq(schema.sessionTable.portal, portal),
        // `session.expires_at` is a UTC wall clock in a `timestamp without time zone` column: a
        // bare `now()` would be coerced through the session TimeZone (#631).
        gt(schema.sessionTable.expiresAt, dbClockUtc()),
      ),
    )
    .for("update")
    .limit(1);
}

export async function hasLiveStepUpSession(
  executor: StepUpExecutor,
  sessionId: string,
  userId: string,
  portal: "agent" | "customer" = "agent",
) {
  const [session] = await lockActiveStepUpSession(
    executor,
    sessionId,
    userId,
    portal,
  );
  return session !== undefined;
}

export async function lockOperationChallenge(
  executor: StepUpExecutor,
  input: {
    id: string;
    personId: string;
    sessionId: string;
    operation: string;
    route: string;
    version: number;
  },
) {
  return await executor
    .select()
    .from(schema.stepUpConfirmationTable)
    .where(
      and(
        eq(schema.stepUpConfirmationTable.id, input.id),
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "operation"),
        eq(schema.stepUpConfirmationTable.operationKey, input.operation),
        eq(schema.stepUpConfirmationTable.routeKey, input.route),
        eq(schema.stepUpConfirmationTable.expectedVersion, input.version),
        eq(schema.stepUpConfirmationTable.state, "challenge"),
        gt(
          schema.stepUpConfirmationTable.challengeExpiresAt,
          sql`clock_timestamp()`,
        ),
      ),
    )
    .for("update")
    .limit(1);
}

export async function lockLiveStepUpChallenge(
  executor: StepUpExecutor,
  input: { challengeId: string; personId: string; sessionId: string },
) {
  return await executor
    .select({
      createdAt: schema.stepUpConfirmationTable.createdAt,
      expiresAt: schema.stepUpConfirmationTable.challengeExpiresAt,
    })
    .from(schema.stepUpConfirmationTable)
    .where(
      and(
        eq(schema.stepUpConfirmationTable.id, input.challengeId),
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.state, "challenge"),
        gt(schema.stepUpConfirmationTable.challengeExpiresAt, dbNowUtc()),
      ),
    )
    .for("update")
    .limit(1);
}

export async function createOperationChallengeRecord(
  executor: StepUpExecutor,
  input: {
    id: string;
    personId: string;
    sessionId: string;
    operation: string;
    route: string;
    version: number;
    bodyHash: Buffer;
    nonceHash: Buffer;
    limit: number;
  },
): Promise<Date | null> {
  const clock = await executor.execute<{
    challenge_expires_at: string;
  }>(sql`SELECT (now() + interval '5 minutes')::text AS challenge_expires_at`);
  const clockRow = clock.rows[0];
  if (!clockRow) throw new Error("Unable to read database challenge time");
  const expiresAt = new Date(clockRow.challenge_expires_at);

  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${input.sessionId}), hashtext(${input.operation}))`,
  );
  const [recent] = await countRecentOperationChallenges(
    executor,
    input.personId,
    input.sessionId,
    input.operation,
  );
  if ((recent?.value ?? 0) >= input.limit) return null;

  await executor
    .update(schema.stepUpConfirmationTable)
    .set({ challengeExpiresAt: sql`now()` })
    .where(
      and(
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "operation"),
        eq(schema.stepUpConfirmationTable.operationKey, input.operation),
        eq(schema.stepUpConfirmationTable.state, "challenge"),
        gt(schema.stepUpConfirmationTable.challengeExpiresAt, sql`now()`),
      ),
    );
  await executor
    .update(schema.stepUpConfirmationTable)
    .set({ state: "consumed", consumedAt: new Date() })
    .where(
      and(
        eq(schema.stepUpConfirmationTable.personId, input.personId),
        eq(schema.stepUpConfirmationTable.sessionId, input.sessionId),
        eq(schema.stepUpConfirmationTable.bindingKind, "operation"),
        eq(schema.stepUpConfirmationTable.operationKey, input.operation),
        eq(schema.stepUpConfirmationTable.state, "issued"),
      ),
    );
  await executor.insert(schema.stepUpConfirmationTable).values({
    id: input.id,
    personId: input.personId,
    sessionId: input.sessionId,
    bindingKind: "operation",
    pendingActionId: null,
    operationKey: input.operation,
    routeKey: input.route,
    expectedVersion: input.version,
    bodyHash: input.bodyHash,
    challengeNonceHash: input.nonceHash,
    state: "challenge",
    challengeExpiresAt: expiresAt,
  });
  return expiresAt;
}

export async function issueOperationTokenRecord(
  executor: StepUpExecutor,
  input: {
    id: string;
    personId: string;
    sessionId: string;
    userId: string;
    portal?: "agent" | "customer";
    operation: string;
    route: string;
    version: number;
    bodyHash: Buffer;
    nonceHash: Buffer;
    tokenHash: Buffer;
    verifyAuthentication: (
      executor: StepUpExecutor,
    ) => Promise<VerifiedStepUpAuthentication | null>;
    finalize: <T>(
      callback: (executor: StepUpExecutor) => Promise<T>,
    ) => Promise<T | null>;
  },
): Promise<{
  authMethod:
    | "password"
    | "totp"
    | "backup_code"
    | "sso_prompt_login"
    | "email_otp";
  issuedAt: Date;
  tokenExpiresAt: Date;
} | null> {
  await executor.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${input.sessionId}), hashtext(${input.operation}))`,
  );
  const [activeSession] = await lockActiveStepUpSession(
    executor,
    input.sessionId,
    input.userId,
    input.portal ?? "agent",
  );
  if (!activeSession) return null;
  const [challenge] = await lockOperationChallenge(executor, input);
  if (!challenge?.bodyHash || !challenge.challengeNonceHash) return null;
  if (!timingSafeEqual(challenge.bodyHash, input.bodyHash)) return null;
  if (!timingSafeEqual(challenge.challengeNonceHash, input.nonceHash)) {
    // A challenge authorizes one verifier attempt; unrelated ids remain untouched.
    await executor
      .update(schema.stepUpConfirmationTable)
      .set({ challengeExpiresAt: sql`now()` })
      .where(
        and(
          eq(schema.stepUpConfirmationTable.id, input.id),
          eq(schema.stepUpConfirmationTable.state, "challenge"),
        ),
      );
    return null;
  }
  const verification = await input.verifyAuthentication(executor);
  if (!verification) {
    await executor
      .update(schema.stepUpConfirmationTable)
      .set({ challengeExpiresAt: sql`now()` })
      .where(
        and(
          eq(schema.stepUpConfirmationTable.id, input.id),
          eq(schema.stepUpConfirmationTable.state, "challenge"),
        ),
      );
    return null;
  }
  const authMethod =
    typeof verification === "string" ? verification : verification.authMethod;
  const authenticatedAt =
    typeof verification === "string" ? undefined : verification.authenticatedAt;
  const finalized = await input.finalize(async (finalExecutor) => {
    const [currentSession] = await lockActiveStepUpSession(
      finalExecutor,
      input.sessionId,
      input.userId,
      input.portal ?? "agent",
    );
    if (!currentSession) return null;
    const [currentChallenge] = await lockOperationChallenge(
      finalExecutor,
      input,
    );
    if (
      !currentChallenge?.bodyHash ||
      !currentChallenge.challengeNonceHash ||
      !timingSafeEqual(currentChallenge.bodyHash, input.bodyHash) ||
      !timingSafeEqual(currentChallenge.challengeNonceHash, input.nonceHash)
    ) {
      return null;
    }
    if (
      typeof verification !== "string" &&
      !(await verification.revalidate(finalExecutor))
    ) {
      await finalExecutor
        .update(schema.stepUpConfirmationTable)
        .set({ challengeExpiresAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(schema.stepUpConfirmationTable.id, input.id),
            eq(schema.stepUpConfirmationTable.state, "challenge"),
          ),
        );
      return null;
    }
    const clock = await finalExecutor.execute<{
      issued_at: string;
      token_expires_at: string;
    }>(
      sql`SELECT clock_timestamp()::text AS issued_at, (clock_timestamp() + interval '5 minutes')::text AS token_expires_at`,
    );
    const clockRow = clock.rows[0];
    if (!clockRow) throw new Error("Unable to read database token time");
    const issuedAt = new Date(clockRow.issued_at);
    const tokenExpiresAt = new Date(clockRow.token_expires_at);
    const updated = await finalExecutor
      .update(schema.stepUpConfirmationTable)
      .set({
        state: "issued",
        tokenHash: input.tokenHash,
        authMethod,
        authenticatedAt: authenticatedAt ?? issuedAt,
        issuedAt,
        tokenExpiresAt,
      })
      .where(
        and(
          eq(schema.stepUpConfirmationTable.id, input.id),
          eq(schema.stepUpConfirmationTable.state, "challenge"),
          gt(
            schema.stepUpConfirmationTable.challengeExpiresAt,
            sql`clock_timestamp()`,
          ),
        ),
      )
      .returning({ id: schema.stepUpConfirmationTable.id });
    if (updated.length === 1 && authMethod === "sso_prompt_login") {
      await finalExecutor
        .update(schema.verificationTable)
        .set({ expiresAt: tokenExpiresAt })
        .where(
          eq(
            schema.verificationTable.identifier,
            `step-up-oidc-verified:${input.id}`,
          ),
        );
    }
    return updated.length === 1
      ? { authMethod, issuedAt, tokenExpiresAt }
      : null;
  });
  if (finalized === null) {
    // Keep a successful verifier one-shot when post-check or minting fails.
    await executor
      .update(schema.stepUpConfirmationTable)
      .set({ challengeExpiresAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(schema.stepUpConfirmationTable.id, input.id),
          eq(schema.stepUpConfirmationTable.state, "challenge"),
        ),
      );
  }
  return finalized;
}

export async function consumeOperationProofRecord(
  executor: StepUpExecutor,
  input: {
    tokenHash: Buffer;
    personId: string;
    sessionId: string;
    operation: string;
    route: string;
    version: number;
    bodyHash: Buffer;
  },
): Promise<{
  authMethod:
    | "password"
    | "totp"
    | "backup_code"
    | "sso_prompt_login"
    | "email_otp";
} | null> {
  const [proof] = await lockOperationProof(executor, input);
  if (!proof?.bodyHash || !proof.authMethod) return null;
  if (!timingSafeEqual(proof.bodyHash, input.bodyHash)) return null;
  if (
    proof.authMethod === "sso_prompt_login" &&
    !(await revalidateSsoStepUpProofRecord(executor, {
      id: proof.id,
      personId: input.personId,
      sessionId: input.sessionId,
      authenticatedAt: proof.authenticatedAt,
      challengeCreatedAt: proof.createdAt,
      challengeExpiresAt: proof.challengeExpiresAt,
    }))
  )
    return null;
  const consumed = await executor
    .update(schema.stepUpConfirmationTable)
    .set({ state: "consumed", consumedAt: sql`now()` })
    .where(
      and(
        eq(schema.stepUpConfirmationTable.id, proof.id),
        eq(schema.stepUpConfirmationTable.state, "issued"),
        gt(
          schema.stepUpConfirmationTable.tokenExpiresAt,
          sql`clock_timestamp()`,
        ),
      ),
    )
    .returning({ id: schema.stepUpConfirmationTable.id });
  if (consumed.length !== 1) return null;
  if (
    proof.authMethod !== "password" &&
    proof.authMethod !== "totp" &&
    proof.authMethod !== "backup_code" &&
    proof.authMethod !== "sso_prompt_login" &&
    proof.authMethod !== "email_otp"
  ) {
    return null;
  }
  return { authMethod: proof.authMethod };
}

async function revalidateSsoStepUpProofRecord(
  executor: StepUpExecutor,
  input: {
    id: string;
    personId: string;
    sessionId: string;
    authenticatedAt: Date | null;
    challengeCreatedAt: Date;
    challengeExpiresAt: Date;
  },
): Promise<boolean> {
  const identifier = `step-up-oidc-verified:${input.id}`;
  const [stored] = await executor
    .select()
    .from(schema.verificationTable)
    .where(eq(schema.verificationTable.identifier, identifier))
    .for("update")
    .limit(1);
  if (!stored || stored.expiresAt <= new Date() || !input.authenticatedAt)
    return false;
  let evidence: Record<string, unknown>;
  try {
    evidence = JSON.parse(stored.value) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (
    evidence.challengeId !== input.id ||
    evidence.sessionId !== input.sessionId ||
    evidence.personId !== input.personId ||
    typeof evidence.userId !== "string" ||
    typeof evidence.connectionId !== "string" ||
    typeof evidence.issuer !== "string" ||
    typeof evidence.subject !== "string" ||
    typeof evidence.configVersion !== "number" ||
    typeof evidence.authTime !== "string" ||
    typeof evidence.callbackReceivedAt !== "string"
  )
    return false;
  const authTime = new Date(evidence.authTime);
  const callbackReceivedAt = new Date(evidence.callbackReceivedAt);
  const timestampSource =
    evidence.timestampSource === undefined
      ? "auth_time"
      : evidence.timestampSource;
  if (timestampSource !== "auth_time" && timestampSource !== "iat")
    return false;
  if (
    Number.isNaN(authTime.getTime()) ||
    Number.isNaN(callbackReceivedAt.getTime()) ||
    authTime.getTime() !== input.authenticatedAt.getTime() ||
    callbackReceivedAt > input.challengeExpiresAt ||
    !isFreshSignedStepUpTimestamp({
      timestamp: authTime,
      source: timestampSource,
      challengeCreatedAt: input.challengeCreatedAt,
      callbackReceivedAt,
    })
  )
    return false;
  const identity = await resolveEligibleSsoStepUpIdentity(executor, {
    sessionId: input.sessionId,
    userId: evidence.userId,
    personId: input.personId,
    expectedConnectionId: evidence.connectionId,
    expectedIssuer: evidence.issuer,
    expectedSubject: evidence.subject,
    expectedConfigVersion: evidence.configVersion,
    forUpdate: true,
  });
  if (
    !identity ||
    identity.sessionId !== input.sessionId ||
    identity.userId !== evidence.userId ||
    (identity.sessionConnectionId !== null &&
      identity.sessionConnectionId !== evidence.connectionId) ||
    identity.personId !== input.personId ||
    identity.personActive !== true ||
    identity.personSide !== "staff" ||
    identity.connectionId !== evidence.connectionId ||
    identity.connectionEnabled !== true ||
    identity.issuer !== evidence.issuer ||
    identity.configVersion !== evidence.configVersion ||
    identity.mfaUpstreamMode !== "off" ||
    identity.subject !== evidence.subject ||
    identity.identityActive !== true
  )
    return false;
  await executor
    .delete(schema.verificationTable)
    .where(eq(schema.verificationTable.id, stored.id));
  return true;
}

export async function getCustomerPortalIdentityRow(userId: string) {
  const rows = await db
    .select({
      personId: schema.personTable.id,
      organisationId: schema.personTable.organisationId,
      side: schema.personTable.side,
      personActive: schema.personTable.active,
      isPlaceholder: schema.personTable.isPlaceholder,
      organisationActive: schema.organisationTable.active,
      organisationPortalAccess: schema.organisationTable.portalAccess,
      organisationDeletedAt: schema.organisationTable.deletedAt,
      scope: schema.membershipTable.scope,
      scopeId: schema.membershipTable.scopeId,
      seesAll: schema.membershipTable.seesAll,
      roleId: schema.roleTable.id,
      roleKey: schema.roleTable.key,
      roleScope: schema.roleTable.scope,
      roleWorkspaceId: schema.roleTable.workspaceId,
      roleIsSystem: schema.roleTable.isSystem,
      roleRank: schema.roleTable.rank,
      roleCapabilities: schema.roleTable.capabilities,
    })
    .from(schema.personTable)
    .innerJoin(
      schema.organisationTable,
      eq(schema.personTable.organisationId, schema.organisationTable.id),
    )
    .innerJoin(
      schema.membershipTable,
      eq(schema.membershipTable.personId, schema.personTable.id),
    )
    .innerJoin(
      schema.roleTable,
      eq(schema.membershipTable.roleId, schema.roleTable.id),
    )
    .where(
      and(
        eq(schema.personTable.userId, userId),
        eq(schema.personTable.side, "customer"),
        eq(schema.personTable.active, true),
        eq(schema.personTable.isPlaceholder, false),
        eq(schema.organisationTable.active, true),
        eq(schema.organisationTable.portalAccess, true),
        isNull(schema.organisationTable.deletedAt),
      ),
    );
  type CustomerPortalIdentityRow = Omit<
    (typeof rows)[number],
    "roleCapabilities"
  > & { roleCapabilities: JsonValue };
  return rows.map(
    (row): CustomerPortalIdentityRow => ({
      ...row,
      roleCapabilities: row.roleCapabilities as JsonValue,
    }),
  );
}

export async function getStoredAuthPluginConfigRows() {
  return await db
    .select({
      id: schema.instancePluginConfigTable.id,
      pluginId: schema.instancePluginConfigTable.pluginId,
      enabled: schema.instancePluginConfigTable.enabled,
      scope: schema.instancePluginConfigTable.scope,
      portalScope: schema.instancePluginConfigTable.portalScope,
      configVersion: schema.instancePluginConfigTable.configVersion,
    })
    .from(schema.instancePluginConfigTable)
    .where(sql`${schema.instancePluginConfigTable.pluginId} like 'auth.%'`);
}

export async function getIdentityConnectionConfigVersions() {
  return await db
    .select({
      id: schema.identityConnectionTable.id,
      configVersion: schema.identityConnectionTable.configVersion,
    })
    .from(schema.identityConnectionTable);
}

export async function getStaffSessionMaxDaysSetting() {
  const [row] = await db
    .select({ days: schema.instanceSettingTable.staffSessionMaxDays })
    .from(schema.instanceSettingTable)
    .where(eq(schema.instanceSettingTable.id, "singleton"))
    .limit(1);
  return row?.days;
}

export async function deleteSessionById(id: string) {
  await db.delete(schema.sessionTable).where(eq(schema.sessionTable.id, id));
}

/** Swaps one credential hash for another; matching the old hash makes a concurrent change win. */
export async function replaceCredentialPasswordHash(
  oldHash: string,
  newHash: string,
) {
  await db
    .update(schema.accountTable)
    .set({ password: newHash })
    .where(
      and(
        eq(schema.accountTable.providerId, "credential"),
        eq(schema.accountTable.password, oldHash),
      ),
    );
}

/** Local auth plugin config rows needed to resolve enabled login methods per portal. */
export async function listLocalAuthPluginConfigRows() {
  return await db
    .select({
      pluginId: schema.instancePluginConfigTable.pluginId,
      enabled: schema.instancePluginConfigTable.enabled,
      scope: schema.instancePluginConfigTable.scope,
      workspaceId: schema.instancePluginConfigTable.workspaceId,
      portalScope: schema.instancePluginConfigTable.portalScope,
    })
    .from(schema.instancePluginConfigTable)
    .where(
      inArray(schema.instancePluginConfigTable.pluginId, [
        "auth.password",
        "auth.magic-link",
        "auth.email-otp",
      ]),
    );
}

export const INITIAL_CREDENTIAL_SESSION_MAX_AGE_MS = 15 * 60_000;

/** Sets an initial local password for a verified passwordless user inside a fresh session window. */
export async function setInitialLocalPasswordForUser(input: {
  userId: string;
  sessionId: string;
  hashedPassword: string;
  portal: "agent" | "customer";
  traceId: string | null;
  spend: StepUpSpender;
  checkFactorState: (
    tx: StepUpExecutor,
  ) => Promise<{ enabled: boolean; required: boolean }>;
}): Promise<"ok" | "forbidden" | "stale_session" | "already_set"> {
  return await db.transaction(async (tx) => {
    const [userRow] = await tx
      .select({
        id: schema.userTable.id,
        emailVerified: schema.userTable.emailVerified,
      })
      .from(schema.userTable)
      .where(eq(schema.userTable.id, input.userId))
      .for("update")
      .limit(1);
    const [sessionRow] = await tx
      .select({ createdAt: schema.sessionTable.createdAt })
      .from(schema.sessionTable)
      .where(
        and(
          eq(schema.sessionTable.id, input.sessionId),
          eq(schema.sessionTable.userId, input.userId),
        ),
      )
      .limit(1);
    const state = await input.checkFactorState(tx);
    if (!userRow?.emailVerified || state.enabled || state.required) {
      return "forbidden";
    }
    if (
      !sessionRow ||
      sessionRow.createdAt.getTime() <
        Date.now() - INITIAL_CREDENTIAL_SESSION_MAX_AGE_MS
    ) {
      return "stale_session";
    }
    const credentials = await tx
      .select({
        id: schema.accountTable.id,
        password: schema.accountTable.password,
      })
      .from(schema.accountTable)
      .where(
        and(
          eq(schema.accountTable.userId, input.userId),
          eq(schema.accountTable.providerId, "credential"),
        ),
      )
      .for("update");
    if (credentials.some((cred) => Boolean(cred.password))) {
      return "already_set";
    }
    await input.spend(tx, { forceRequired: true });
    const emptyRow = credentials[0];
    if (emptyRow) {
      await tx
        .update(schema.accountTable)
        .set({ password: input.hashedPassword, updatedAt: new Date() })
        .where(eq(schema.accountTable.id, emptyRow.id));
    } else {
      await tx.insert(schema.accountTable).values({
        accountId: input.userId,
        providerId: "credential",
        userId: input.userId,
        password: input.hashedPassword,
      });
    }
    await tx
      .delete(schema.sessionTable)
      .where(
        and(
          eq(schema.sessionTable.userId, input.userId),
          ne(schema.sessionTable.id, input.sessionId),
        ),
      );
    await appendAuditLog(tx, {
      action: "auth.password_changed",
      actorId: input.userId,
      actorType: "person",
      traceId: input.traceId,
      workspaceId: null,
      entityType: "person",
      entityId: input.userId,
      after: { portal: input.portal, mode: "initial" },
    });
    return "ok";
  });
}

/** Reads the verified email address and locale for a user requesting an email OTP step-up. */
export async function getUserEmailForStepUp(userId: string) {
  const [row] = await db
    .select({
      email: schema.userTable.email,
      emailVerified: schema.userTable.emailVerified,
      locale: schema.userTable.locale,
    })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, userId))
    .limit(1);
  return row ?? null;
}

/** Locks an active step-up challenge, verifies the nonce, and stores a hashed email OTP verification row. */
export async function storeStepUpEmailOtpChallenge(input: {
  challengeId: string;
  sessionId: string;
  personId: string;
  nonceHash: Buffer;
  identifier: string;
  valueJson: string;
  ttlMs: number;
}): Promise<Date | null> {
  return await db.transaction(async (tx) => {
    const [challenge] = await tx
      .select({
        id: schema.stepUpConfirmationTable.id,
        sessionId: schema.stepUpConfirmationTable.sessionId,
        personId: schema.stepUpConfirmationTable.personId,
        nonceHash: schema.stepUpConfirmationTable.challengeNonceHash,
        expiresAt: schema.stepUpConfirmationTable.challengeExpiresAt,
        state: schema.stepUpConfirmationTable.state,
      })
      .from(schema.stepUpConfirmationTable)
      .where(eq(schema.stepUpConfirmationTable.id, input.challengeId))
      .for("update")
      .limit(1);
    if (
      !challenge ||
      challenge.state !== "challenge" ||
      challenge.expiresAt <= new Date() ||
      challenge.sessionId !== input.sessionId ||
      challenge.personId !== input.personId ||
      !timingSafeEqual(challenge.nonceHash, input.nonceHash)
    ) {
      return null;
    }
    const expiresAt = new Date(
      Math.min(Date.now() + input.ttlMs, challenge.expiresAt.getTime()),
    );
    await tx
      .delete(schema.verificationTable)
      .where(eq(schema.verificationTable.identifier, input.identifier));
    await tx.insert(schema.verificationTable).values({
      identifier: input.identifier,
      value: input.valueJson,
      expiresAt,
    });
    return expiresAt;
  });
}

/** Locks a pending step-up email OTP verification row inside an active transaction. */
export async function lockStepUpEmailOtpRow(
  executor: StepUpExecutor,
  identifier: string,
) {
  const [row] = await executor
    .select({
      id: schema.verificationTable.id,
      value: schema.verificationTable.value,
      expiresAt: schema.verificationTable.expiresAt,
    })
    .from(schema.verificationTable)
    .where(eq(schema.verificationTable.identifier, identifier))
    .for("update")
    .limit(1);
  return row ?? null;
}

/** Deletes a consumed step-up email OTP verification row inside an active transaction. */
export async function deleteStepUpEmailOtpRow(
  executor: StepUpExecutor,
  id: string,
) {
  await executor
    .delete(schema.verificationTable)
    .where(eq(schema.verificationTable.id, id));
}
