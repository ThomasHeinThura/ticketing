import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type {
  BetterAuthOptions,
  DBAdapter,
  DBTransactionAdapter,
  Where,
} from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { and, eq, inArray, like, ne, type SQL } from "drizzle-orm";
import { appendAuditLog } from "../audit/audit-writer";
import { RESET_IDENTIFIER_PREFIX } from "../auth/password-reset";
import { lockFirstUserPromotion } from "../auth/repository";
import db, { schema as importedSchema } from "../database";
import {
  apikeyTable,
  pendingActionTable,
  personTable,
  sessionTable,
  userTable,
  verificationTable,
} from "../database/schema";
import { appendAuditSavepoint } from "../events/audit-savepoint";
import { enqueueOutboxEvent, eventScope } from "../events/outbox";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../instance/observability/audit-failure-notifier";
import { recordAuditWriteFailure } from "../instance/observability/runtime";
import { revokeAllGrantsForUserIn } from "../mcp-oauth/revoke-all";
import {
  lockPendingActionLifecycle,
  reportPendingActionAuditFailures,
} from "./lifecycle-invalidation";
import { evaluateActionRequiredAccess } from "./required-access";

type PendingActionTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

export type ExplicitCredentialMutation = {
  kind: "api_key" | "session";
  route: string;
};

type PendingActionInvalidationReason =
  | "credential_revoked"
  | "reach_lost"
  | "capability_removed"
  | "version_changed"
  | "scope_changed";

type PasswordSessionSource = {
  id: string;
  userId: string;
  portal: "agent" | "customer";
  identityConnectionId: string | null;
  activeOrganizationId: string | null;
  activeTeamId: string | null;
};
type ExplicitCredentialMutationState = ExplicitCredentialMutation & {
  deleteFailure: unknown | null;
  passwordSessionSource?: PasswordSessionSource;
  otherSessionGrantsRevoked?: boolean;
};

export function setPasswordSessionSource(source: PasswordSessionSource) {
  const state = explicitMutationStorage.getStore();
  if (state?.route !== "/change-password")
    throw new Error("Password change transaction required");
  state.passwordSessionSource = source;
}

export function getPasswordSessionSource() {
  const state = explicitMutationStorage.getStore();
  return state?.route === "/change-password"
    ? state.passwordSessionSource
    : undefined;
}

const explicitMutationStorage =
  new AsyncLocalStorage<ExplicitCredentialMutationState>();
const transactionStorage = new AsyncLocalStorage<PendingActionTransaction>();
const firstUserAdmissionStorage =
  new AsyncLocalStorage<PendingActionTransaction>();

type SelfProfileMutation = {
  userId: string;
  portal: "agent" | "customer";
  actorIp: string | null;
  userAgent: string | null;
  traceId: string;
  authorizedUserId?: string;
  pendingAuditFailures: number;
};
const selfProfileMutationStorage = new AsyncLocalStorage<SelfProfileMutation>();

export function withSelfProfileMutation<T>(
  actor: Omit<SelfProfileMutation, "authorizedUserId" | "pendingAuditFailures">,
  callback: () => Promise<T>,
): Promise<T> {
  return selfProfileMutationStorage.run(
    { ...actor, pendingAuditFailures: 0 },
    callback,
  );
}

async function notifyProfileAuditFailures(count: number) {
  for (let index = 0; index < count; index += 1) {
    try {
      await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
    } catch {
      // A committed profile edit must not become a failed response if alert delivery fails.
    }
  }
}

export function authorizeSelfProfileMutation(
  userId: string,
  portal: "agent" | "customer",
) {
  const state = selfProfileMutationStorage.getStore();
  if (!state || state.userId !== userId || state.portal !== portal)
    throw new Error("Self-profile update requires its authorized request");
  state.authorizedUserId = userId;
}

class FirstUserAdmissionRollback extends Error {
  constructor(readonly response: Response) {
    super("First-user signup did not succeed");
  }
}

/** Enlist every Better Auth signup write and hook in the promotion-lock transaction. */
export async function withFirstUserAdmissionTransaction<T>(
  callback: () => Promise<T>,
): Promise<T> {
  if (firstUserAdmissionStorage.getStore()) return callback();
  try {
    return await db.transaction(async (tx) => {
      await lockFirstUserPromotion(tx);
      return transactionStorage.run(tx, () =>
        firstUserAdmissionStorage.run(tx, async () => {
          const result = await callback();
          if (result instanceof Response && result.status >= 400) {
            throw new FirstUserAdmissionRollback(result);
          }
          return result;
        }),
      );
    });
  } catch (error) {
    if (error instanceof FirstUserAdmissionRollback) return error.response as T;
    throw error;
  }
}

export function currentFirstUserAdmissionTransaction() {
  return firstUserAdmissionStorage.getStore() ?? null;
}

type TotpEnrollmentContext = {
  pendingActionAuditFailures: number;
  mutationAuditFailures: number;
  afterCommit: Array<() => Promise<void>>;
};
const totpEnrollmentStorage = new AsyncLocalStorage<TotpEnrollmentContext>();

type AccountDeletionContext = {
  auditFailures: number;
  retryRequested: boolean;
  userId: string | null;
};
const accountDeletionStorage = new AsyncLocalStorage<AccountDeletionContext>();

export class AccountDeletionRetryError extends Error {
  constructor() {
    super("Account workspace closure changed; retry the deletion transaction");
    this.name = "AccountDeletionRetryError";
  }
}

class PasswordChangeResponseRollback extends Error {
  constructor(
    readonly outcome: {
      result: unknown;
      state: ExplicitCredentialMutationState;
    },
  ) {
    super("Password change failed; transaction rolled back");
  }
}

/** The route marker is server-owned and exists only around the Better Auth handler. */
export async function withExplicitCredentialMutation<T>(
  mutation: ExplicitCredentialMutation,
  callback: () => Promise<T>,
): Promise<{ result: T; state: ExplicitCredentialMutationState }> {
  if (mutation.route === "/change-password" && !transactionStorage.getStore()) {
    try {
      return await withTotpSessionEnrollment(
        async () => {
          const outcome = await withExplicitCredentialMutation(
            mutation,
            callback,
          );
          if (
            outcome.state.deleteFailure ||
            (outcome.result instanceof Response && !outcome.result.ok)
          ) {
            throw new PasswordChangeResponseRollback(outcome);
          }
          return outcome;
        },
        { markExplicitSessionMutation: false },
      );
    } catch (error) {
      if (error instanceof PasswordChangeResponseRollback)
        return error.outcome as {
          result: T;
          state: ExplicitCredentialMutationState;
        };
      throw error;
    }
  }
  const state: ExplicitCredentialMutationState = {
    ...mutation,
    deleteFailure: null,
  };
  const result = await explicitMutationStorage.run(state, callback);
  return { result, state };
}

/**
 * The Drizzle adapter transaction callback exposes only a Better Auth adapter.
 * This proxy captures the underlying Drizzle transaction while preserving the
 * callback adapter and all Better Auth option transforms/hooks.
 */
function databaseWithTransactionContext(): typeof db {
  return new Proxy(db, {
    get(target, property, receiver) {
      const tx = transactionStorage.getStore();
      if (property === "transaction") {
        return (
          callback: (tx: PendingActionTransaction) => Promise<unknown>,
          ...args: unknown[]
        ) => {
          if (tx) {
            return tx.transaction(
              (nested) =>
                transactionStorage.run(nested, () => callback(nested)),
              ...(args as []),
            );
          }
          // `db` is itself a lazy proxy. Resolve its transaction method only
          // when Better Auth starts a transaction, not while auth.ts imports
          // or the Drizzle adapter inspects this proxy.
          const openTransaction = Reflect.get(
            target,
            property,
            receiver,
          ) as typeof db.transaction;
          return openTransaction(
            (opened) => transactionStorage.run(opened, () => callback(opened)),
            ...(args as []),
          );
        };
      }
      if (tx) return Reflect.get(tx, property, tx);
      return Reflect.get(target, property, receiver);
    },
  });
}

const credentialDatabase = databaseWithTransactionContext();

class CredentialRevocationFailure extends Error {
  constructor(readonly originalError: unknown) {
    super("Explicit credential revocation failed");
    this.name = "CredentialRevocationFailure";
  }
}

class TotpResponseRollback extends Error {
  constructor(readonly response: Response) {
    super("Better Auth returned a server failure during TOTP enrollment");
    this.name = "TotpResponseRollback";
  }
}

/** Run a factor enrollment or password-session rotation with lifecycle writes atomically. */
export async function withTotpSessionEnrollment<T>(
  callback: (executor: PendingActionTransaction) => Promise<T>,
  options: { markExplicitSessionMutation?: boolean } = {},
): Promise<T> {
  const current = totpEnrollmentStorage.getStore();
  if (current) {
    const tx = transactionStorage.getStore();
    if (!tx) throw new Error("TOTP enrollment transaction is unavailable");
    return callback(tx);
  }

  let outcome: {
    result: T;
    pendingActionAuditFailures: number;
    mutationAuditFailures: number;
    afterCommit: Array<() => Promise<void>>;
  };
  try {
    outcome = await db.transaction(async (tx) => {
      await lockPendingActionLifecycle(tx);
      const context: TotpEnrollmentContext = {
        pendingActionAuditFailures: 0,
        mutationAuditFailures: 0,
        afterCommit: [],
      };
      return totpEnrollmentStorage.run(context, () =>
        transactionStorage.run(tx, async () => {
          let result: T;
          if (options.markExplicitSessionMutation === false) {
            result = await callback(tx);
          } else {
            const marked = await withExplicitCredentialMutation(
              { kind: "session", route: "/two-factor/verify-totp" },
              () => callback(tx),
            );
            result = marked.result;
            if (marked.state.deleteFailure) {
              throw new CredentialRevocationFailure(marked.state.deleteFailure);
            }
          }
          if (result instanceof Response && result.status >= 500) {
            throw new TotpResponseRollback(result);
          }
          return {
            result,
            pendingActionAuditFailures: context.pendingActionAuditFailures,
            mutationAuditFailures: context.mutationAuditFailures,
            afterCommit: context.afterCommit,
          };
        }),
      );
    });
  } catch (error) {
    if (error instanceof TotpResponseRollback) return error.response as T;
    throw error;
  }

  await reportPendingActionAuditFailures(outcome.pendingActionAuditFailures);
  for (let index = 0; index < outcome.mutationAuditFailures; index += 1) {
    recordAuditWriteFailure("mutation");
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  }
  for (const callback of outcome.afterCommit) await callback();
  return outcome.result;
}

/**
 * Run one local-factor provider call as an enlisted savepoint while a step-up
 * entrypoint owns the lifecycle transaction. Child hook effects and audit
 * counters become visible to the outer commit only after the savepoint succeeds.
 */
export async function withEnlistedLocalFactorVerification<T>(
  callback: (executor: PendingActionTransaction) => Promise<T>,
): Promise<T> {
  const tx = transactionStorage.getStore();
  const parent = totpEnrollmentStorage.getStore();
  if (!tx || !parent) {
    throw new Error("Local-factor verification requires lifecycle admission");
  }

  const child: TotpEnrollmentContext = {
    pendingActionAuditFailures: 0,
    mutationAuditFailures: 0,
    afterCommit: [],
  };
  const result = await tx.transaction(async (nested) => {
    const marked = await totpEnrollmentStorage.run(child, () =>
      transactionStorage.run(nested, () =>
        withExplicitCredentialMutation(
          { kind: "session", route: "/two-factor/verify-totp" },
          () => callback(nested),
        ),
      ),
    );
    if (marked.state.deleteFailure) {
      throw new CredentialRevocationFailure(marked.state.deleteFailure);
    }
    if (marked.result instanceof Response && marked.result.status >= 500) {
      throw new TotpResponseRollback(marked.result);
    }
    return marked.result;
  });

  parent.pendingActionAuditFailures += child.pendingActionAuditFailures;
  parent.mutationAuditFailures += child.mutationAuditFailures;
  parent.afterCommit.push(...child.afterCommit);
  return result;
}

export function isCredentialRevocationFailure(error: unknown): error is Error {
  return error instanceof CredentialRevocationFailure;
}

/** The TOTP after-hook may only register nontransactional effects after commit. */
export function afterTotpEnrollmentCommit(callback: () => Promise<void>) {
  const context = totpEnrollmentStorage.getStore();
  if (!context) {
    throw new Error("TOTP enrollment requires its outer transaction");
  }
  context.afterCommit.push(callback);
}

/** Queue a provider side effect in the current child/root transaction when present. */
export function runOrAfterTotpEnrollmentCommit(
  callback: () => Promise<void>,
): Promise<void> {
  const context = totpEnrollmentStorage.getStore();
  if (context) {
    context.afterCommit.push(callback);
    return Promise.resolve();
  }
  return callback();
}

export function currentTotpEnrollmentTransaction() {
  const tx = transactionStorage.getStore();
  if (!tx || !totpEnrollmentStorage.getStore()) {
    throw new Error("TOTP enrollment requires its outer transaction");
  }
  return tx;
}

export function noteTotpEnrollmentMutationAuditFailure() {
  const context = totpEnrollmentStorage.getStore();
  if (!context) {
    throw new Error("TOTP enrollment requires its outer transaction");
  }
  context.mutationAuditFailures += 1;
}

/** Revoke exactly the peer sessions Better Auth's TOTP enrollment sweeps. */
export async function revokeTotpPeerSessions(
  userId: string,
  verifiedSessionId: string,
) {
  const tx = transactionStorage.getStore();
  const context = totpEnrollmentStorage.getStore();
  if (!tx || !context) {
    throw new Error(
      "TOTP peer-session revocation requires its outer transaction",
    );
  }
  const revokedSessions = await sessionRowsQuery(
    tx,
    and(
      eq(sessionTable.userId, userId),
      ne(sessionTable.id, verifiedSessionId),
    ),
  );
  for (const session of revokedSessions) {
    context.pendingActionAuditFailures +=
      await invalidatePendingActionsForCredential(tx, {
        type: "session",
        id: session.id,
      });
  }
  if (revokedSessions.length === 0) return;

  const selectedIds = revokedSessions.map(({ id }) => id).sort();
  const deletedSessions = await tx
    .delete(sessionTable)
    .where(inArray(sessionTable.id, selectedIds))
    .returning({ id: sessionTable.id });
  const deletedIds = deletedSessions.map(({ id }) => id).sort();
  if (
    selectedIds.length !== deletedIds.length ||
    selectedIds.some((id, index) => id !== deletedIds[index])
  ) {
    throw new Error("TOTP peer-session deletion did not match its locked set");
  }
}

/**
 * Run one exact Better Auth account-deletion entrypoint in a request-local
 * transaction. Its adapter calls, account cleanup hook and pending-action
 * invalidations all resolve to the same Drizzle transaction.
 */
export async function withAccountDeletionTransaction<T>(
  callback: () => Promise<T>,
): Promise<T> {
  const existing = accountDeletionStorage.getStore();
  if (existing) return callback();

  for (let attempt = 0; ; attempt += 1) {
    try {
      const outcome = await db.transaction(async (tx) => {
        await lockPendingActionLifecycle(tx);
        const context: AccountDeletionContext = {
          auditFailures: 0,
          retryRequested: false,
          userId: null,
        };
        return accountDeletionStorage.run(context, () =>
          transactionStorage.run(tx, async () => {
            const result = await callback();
            if (context.retryRequested) throw new AccountDeletionRetryError();
            if (context.userId) {
              const [remainingUser] = await tx
                .select({ id: userTable.id })
                .from(userTable)
                .where(eq(userTable.id, context.userId))
                .limit(1);
              if (remainingUser) {
                throw new Error(
                  "Better Auth account deletion did not complete",
                );
              }
            }
            return { result, auditFailures: context.auditFailures };
          }),
        );
      });
      await reportPendingActionAuditFailures(outcome.auditFailures);
      return outcome.result;
    } catch (error) {
      if (!(error instanceof AccountDeletionRetryError) || attempt >= 4) {
        throw error;
      }
    }
  }
}

/** Called by the existing Better Auth beforeDelete hook inside the outer tx. */
export async function invalidateAccountDeletionCredentials(
  userId: string,
  tx: PendingActionTransaction,
) {
  const context = accountDeletionStorage.getStore();
  if (!context || transactionStorage.getStore() !== tx) {
    throw new Error("Account deletion requires its request transaction");
  }
  context.userId = userId;
  const occurredAt = new Date();
  // Lock the linked identity before credential/action rows. Expiry cleanup may
  // already have removed the original session, but account teardown still
  // removes this person's ability to act on any remaining request.
  const linkedPeople = await tx
    .select({ id: personTable.id })
    .from(personTable)
    .where(eq(personTable.userId, userId))
    .orderBy(personTable.id)
    .for("update");
  if (linkedPeople.length > 1) {
    throw new Error("Account deletion found multiple linked people");
  }
  const sessions = await tx
    .select({ id: sessionTable.id })
    .from(sessionTable)
    .where(eq(sessionTable.userId, userId))
    .orderBy(sessionTable.id)
    .for("update");
  const apiKeys = await tx
    .select({ id: apikeyTable.id })
    .from(apikeyTable)
    .where(eq(apikeyTable.userId, userId))
    .orderBy(apikeyTable.id)
    .for("update");
  const credentials = [
    ...sessions.map(({ id }) => ({ type: "session" as const, id })),
    ...apiKeys.map(({ id }) => ({ type: "api_key" as const, id })),
  ].sort(
    (left, right) =>
      left.type.localeCompare(right.type) || left.id.localeCompare(right.id),
  );
  for (const credential of credentials) {
    context.auditFailures += await invalidatePendingActionsForCredential(
      tx,
      credential,
      occurredAt,
    );
  }

  const personId = linkedPeople[0]?.id;
  if (!personId) return;
  const residualActions = await tx
    .select()
    .from(pendingActionTable)
    .where(
      and(
        eq(pendingActionTable.requestedByPersonId, personId),
        eq(pendingActionTable.state, "pending"),
      ),
    )
    .orderBy(pendingActionTable.id)
    .for("update");
  for (const action of residualActions) {
    context.auditFailures += await invalidatePendingActionRow(
      tx,
      action,
      "capability_removed",
      occurredAt,
    );
  }
}

export function currentAccountDeletionTransaction() {
  const context = accountDeletionStorage.getStore();
  const tx = transactionStorage.getStore();
  if (!context || !tx) {
    throw new Error("Account deletion requires its request transaction");
  }
  return tx;
}

export function hasAccountDeletionTransaction() {
  return accountDeletionStorage.getStore() !== undefined;
}

export function requestAccountDeletionRetry() {
  const context = accountDeletionStorage.getStore();
  if (!context) throw new Error("Account deletion retry has no request scope");
  context.retryRequested = true;
}

function currentTransaction(): PendingActionTransaction {
  const tx = transactionStorage.getStore();
  if (!tx) {
    throw new Error("Credential revocation requires its adapter transaction");
  }
  return tx;
}

type AdapterWhere = Where[];
type AdapterUpdateManyInput = Parameters<
  DBAdapter<BetterAuthOptions>["updateMany"]
>[0];
type AdapterUpdateInput = Parameters<DBAdapter<BetterAuthOptions>["update"]>[0];

function exactSelector(where: AdapterWhere | undefined, allowedField: string) {
  const selector = where?.[0];
  if (
    !selector ||
    where?.length !== 1 ||
    selector.field !== allowedField ||
    selector.operator !== undefined
  ) {
    return undefined;
  }
  return selector;
}

function exactInSelector(
  where: AdapterWhere | undefined,
  allowedField: string,
) {
  const selector = where?.[0];
  if (
    !selector ||
    where?.length !== 1 ||
    selector.field !== allowedField ||
    selector.operator !== "in" ||
    !Array.isArray(selector.value) ||
    !selector.value.every((value) => typeof value === "string")
  ) {
    return undefined;
  }
  return selector;
}

/**
 * Permanently invalidate still-pending actions tied to one explicit credential
 * revocation. The caller holds the lifecycle gate and the credential row lock.
 */
export async function invalidatePendingActionsForCredential(
  tx: PendingActionTransaction,
  credential: { type: "session" | "api_key"; id: string },
  occurredAt = new Date(),
): Promise<number> {
  const pendingRows = await tx
    .select()
    .from(pendingActionTable)
    .where(
      and(
        eq(pendingActionTable.credentialType, credential.type),
        eq(pendingActionTable.credentialId, credential.id),
        eq(pendingActionTable.state, "pending"),
      ),
    )
    .orderBy(pendingActionTable.id)
    .for("update");

  let auditFailures = 0;
  for (const row of pendingRows) {
    auditFailures += await invalidatePendingActionRow(
      tx,
      row,
      "credential_revoked",
      occurredAt,
    );
  }
  return auditFailures;
}

async function invalidatePendingActionRow(
  tx: PendingActionTransaction,
  row: typeof pendingActionTable.$inferSelect,
  reason: PendingActionInvalidationReason,
  occurredAt: Date,
): Promise<number> {
  const [invalidated] = await tx
    .update(pendingActionTable)
    .set({
      state: "invalidated",
      invalidationReason: reason,
      decidedByPersonId: null,
      decisionSessionId: null,
      decidedAt: occurredAt,
    })
    .where(
      and(
        eq(pendingActionTable.id, row.id),
        eq(pendingActionTable.state, "pending"),
      ),
    )
    .returning({ id: pendingActionTable.id });
  if (!invalidated) return 0;

  await enqueueOutboxEvent(tx, {
    id: `evt_${randomUUID()}`,
    kind: "pending_action.decided",
    occurredAt: occurredAt.toISOString(),
    actor: {
      type: "system",
      id: null,
      name: "TaskDesk credential lifecycle",
    },
    scope: eventScope({
      workspaceId: row.workspaceId,
      organisationId: row.organisationId,
      projectId: row.projectId,
    }),
    payload: {
      key: row.id,
      url: `/dashboard/settings/account/pending-actions/${row.id}`,
      pendingActionId: row.id,
      outcome: "invalidated",
      invalidationReason: reason,
    },
    causationId: null,
    depth: 0,
    originAutomationId: null,
  });

  try {
    await tx.transaction(async (auditTx) =>
      appendAuditLog(auditTx, {
        actorId: null,
        actorType: "system",
        traceId: row.traceId,
        workspaceId: row.workspaceId,
        projectId: row.projectId,
        organisationId: row.organisationId,
        action: "pending_action.decided",
        entityType: "pending_action",
        entityId: row.id,
        before: { state: "pending" },
        after: { state: "invalidated", invalidationReason: reason },
      }),
    );
  } catch {
    return 1;
  }
  return 0;
}

export async function invalidatePendingActionForReason(
  tx: PendingActionTransaction,
  id: string,
  reason: Exclude<PendingActionInvalidationReason, "credential_revoked">,
  occurredAt: Date,
) {
  const [row] = await tx
    .select()
    .from(pendingActionTable)
    .where(
      and(
        eq(pendingActionTable.id, id),
        eq(pendingActionTable.state, "pending"),
      ),
    )
    .for("update")
    .limit(1);
  return row ? invalidatePendingActionRow(tx, row, reason, occurredAt) : 0;
}

async function runCredentialAdapterTransaction<R>(
  adapter: DBAdapter<BetterAuthOptions>,
  callback: (
    txAdapter: DBTransactionAdapter<BetterAuthOptions>,
    tx: PendingActionTransaction,
  ) => Promise<{ result: R; auditFailures?: number }>,
): Promise<R> {
  let outcome: { result: R; auditFailures?: number };
  try {
    outcome = await adapter.transaction(async (txAdapter) => {
      const tx = currentTransaction();
      await lockPendingActionLifecycle(tx);
      return callback(txAdapter, tx);
    });
  } catch (error) {
    const state = explicitMutationStorage.getStore();
    if (state) state.deleteFailure ??= error;
    throw error;
  }
  const accountDeletion = accountDeletionStorage.getStore();
  const totpContext = totpEnrollmentStorage.getStore();
  if (accountDeletion) {
    accountDeletion.auditFailures += outcome.auditFailures ?? 0;
  } else if (totpContext) {
    totpContext.pendingActionAuditFailures += outcome.auditFailures ?? 0;
  } else {
    await reportPendingActionAuditFailures(outcome.auditFailures ?? 0);
  }
  return outcome.result;
}

function markCredentialMutationFailure(error: unknown) {
  const state = explicitMutationStorage.getStore();
  if (state) {
    state.deleteFailure = error;
  }
}

function sessionRowsQuery(
  tx: PendingActionTransaction,
  condition: SQL | undefined,
) {
  if (!condition) throw new Error("A session revocation needs a selector");
  return tx
    .select({ id: sessionTable.id, userId: sessionTable.userId })
    .from(sessionTable)
    .where(condition)
    .orderBy(sessionTable.id)
    .for("update");
}

async function invalidatePendingActionsForCredentials(
  tx: PendingActionTransaction,
  credentials: Array<{ type: "session" | "api_key"; id: string }>,
  occurredAt: Date,
) {
  const unique = new Map(
    credentials.map((credential) => [
      `${credential.type}:${credential.id}`,
      credential,
    ]),
  );
  const ordered = [...unique.values()].sort(
    (left, right) =>
      left.type.localeCompare(right.type) || left.id.localeCompare(right.id),
  );
  let auditFailures = 0;
  for (const credential of ordered) {
    auditFailures += await invalidatePendingActionsForCredential(
      tx,
      credential,
      occurredAt,
    );
  }
  return auditFailures;
}

/** Lock and invalidate every session row a user-wide app mutation revokes. */
export async function lockAndInvalidateUserSessions(
  tx: PendingActionTransaction,
  userId: string,
  occurredAt = new Date(),
) {
  const sessions = await sessionRowsQuery(tx, eq(sessionTable.userId, userId));
  const auditFailures = await invalidatePendingActionsForCredentials(
    tx,
    sessions.map(({ id }) => ({ type: "session" as const, id })),
    occurredAt,
  );
  return { sessions, auditFailures };
}

/** Lock and invalidate the live sessions and API keys a user-wide mutation revokes. */
export async function lockAndInvalidateUserCredentials(
  tx: PendingActionTransaction,
  userId: string,
  occurredAt = new Date(),
) {
  const sessions = await lockAndInvalidateUserSessions(tx, userId, occurredAt);
  const apiKeys = await tx
    .select({ id: apikeyTable.id })
    .from(apikeyTable)
    .where(
      and(eq(apikeyTable.referenceId, userId), eq(apikeyTable.enabled, true)),
    )
    .orderBy(apikeyTable.id)
    .for("update");
  const auditFailures = await invalidatePendingActionsForCredentials(
    tx,
    apiKeys.map(({ id }) => ({ type: "api_key" as const, id })),
    occurredAt,
  );
  return {
    sessions: sessions.sessions,
    apiKeys,
    auditFailures: sessions.auditFailures + auditFailures,
  };
}

/** Lock and invalidate every session row the identity-connection disable removes. */
export async function lockAndInvalidateConnectionSessions(
  tx: PendingActionTransaction,
  connectionId: string,
  occurredAt = new Date(),
) {
  const sessions = await sessionRowsQuery(
    tx,
    eq(sessionTable.identityConnectionId, connectionId),
  );
  const auditFailures = await invalidatePendingActionsForCredentials(
    tx,
    sessions.map(({ id }) => ({ type: "session" as const, id })),
    occurredAt,
  );
  return { sessions, auditFailures };
}

function isExplicitSessionMutation(
  state: ExplicitCredentialMutationState | undefined,
) {
  return state?.kind === "session";
}

/** Build the installed Drizzle adapter and wrap PA-9 revocation and self-profile writes. */
export function createCredentialAwareDrizzleAdapter() {
  return (options: BetterAuthOptions): DBAdapter<BetterAuthOptions> => {
    const base = drizzleAdapter(credentialDatabase, {
      provider: "pg",
      transaction: true,
      schema: {
        ...importedSchema,
        user: importedSchema.userTable,
        account: importedSchema.accountTable,
        session: importedSchema.sessionTable,
        verification: importedSchema.verificationTable,
        twoFactor: importedSchema.twoFactorTable,
        apikey: importedSchema.apikeyTable,
      },
    })(options);

    // better-auth 1.7 runs core credential writes (e.g. changePassword's
    // `deleteUserSessions`) inside `runWithTransaction`, which hands the
    // internal adapter the callback adapter of `adapter.transaction(cb)`, not
    // this wrapper. The transaction adapter is therefore wrapped too, so PA-9
    // revocation writes cannot bypass the interception by running in a
    // transaction. Nested revocation transactions on `base` become savepoints
    // of the open one through `credentialDatabase`'s transaction context.
    const wrapped = withCredentialRevocationWrites(base, base);
    return {
      ...wrapped,
      transaction: async <R>(
        callback: (
          txAdapter: DBTransactionAdapter<BetterAuthOptions>,
        ) => Promise<R>,
      ) => {
        const profile = selfProfileMutationStorage.getStore();
        const pendingBefore = profile?.pendingAuditFailures ?? 0;
        // A committed child savepoint may still be rolled back by its parent.
        const hasParent = transactionStorage.getStore() !== undefined;
        try {
          const result = await base.transaction<R>((txAdapter) =>
            callback(withCredentialRevocationWrites(txAdapter, base)),
          );
          if (profile && !hasParent) {
            const committed = profile.pendingAuditFailures - pendingBefore;
            profile.pendingAuditFailures = pendingBefore;
            await notifyProfileAuditFailures(committed);
          }
          return result;
        } catch (error) {
          if (profile) profile.pendingAuditFailures = pendingBefore;
          throw error;
        }
      },
    };
  };
}

function withCredentialRevocationWrites<
  A extends DBTransactionAdapter<BetterAuthOptions>,
>(target: A, base: DBAdapter<BetterAuthOptions>): A {
  return {
    ...target,
    create: async <T extends Record<string, unknown>, R = T>(input: {
      model: string;
      data: Omit<T, "id">;
      select?: string[];
      forceAllowId?: boolean;
    }): Promise<R> => {
      const data = input.data as Record<string, unknown>;
      if (
        input.model !== "verification" ||
        typeof data.identifier !== "string" ||
        !data.identifier.startsWith(RESET_IDENTIFIER_PREFIX) ||
        typeof data.value !== "string"
      )
        return target.create<T, R>(input);
      const userId = data.value;
      return runCredentialAdapterTransaction(base, async (txAdapter, tx) => {
        await tx
          .select({ id: userTable.id })
          .from(userTable)
          .where(eq(userTable.id, userId))
          .for("update");
        await tx
          .delete(verificationTable)
          .where(
            and(
              eq(verificationTable.value, userId),
              like(verificationTable.identifier, `${RESET_IDENTIFIER_PREFIX}%`),
            ),
          );
        return { result: await txAdapter.create<T, R>(input) };
      });
    },
    updateMany: async (input: AdapterUpdateManyInput) => {
      if (input.model !== "account" || input.update.password === undefined)
        return target.updateMany(input);
      const userId = input.where?.find(
        (w) =>
          w.field === "userId" && typeof w.value === "string" && !w.operator,
      )?.value;
      if (typeof userId !== "string")
        throw new Error("Password update requires exact user selector");
      return runCredentialAdapterTransaction(base, async (txAdapter, tx) => {
        await tx
          .select({ id: userTable.id })
          .from(userTable)
          .where(eq(userTable.id, userId))
          .for("update");
        const result = await txAdapter.updateMany(input);
        let auditFailures = 0;
        if (result > 0) {
          await tx
            .delete(verificationTable)
            .where(
              and(
                eq(verificationTable.value, userId),
                like(
                  verificationTable.identifier,
                  `${RESET_IDENTIFIER_PREFIX}%`,
                ),
              ),
            );
          // Password change and reset end connected apps; a failed revoke rolls the change back.
          auditFailures = (
            await revokeAllGrantsForUserIn(tx, userId, "password_change")
          ).auditFailures;
        }
        return { result, auditFailures };
      });
    },
    update: async <T>(input: AdapterUpdateInput) => {
      const profile = selfProfileMutationStorage.getStore();
      if (profile && input.model === "user") {
        const selector = exactSelector(input.where, "id");
        const userId = profile.authorizedUserId;
        if (
          !userId ||
          selector?.value !== userId ||
          Object.keys(input.update).some(
            (field) =>
              !["name", "locale", "image", "updatedAt"].includes(field),
          )
        )
          throw new Error("Unexpected self-profile update");

        const write = async (
          tx: PendingActionTransaction,
          update: DBTransactionAdapter<BetterAuthOptions>["update"],
        ) => {
          const [before] = await tx
            .select({
              name: userTable.name,
              locale: userTable.locale,
              image: userTable.image,
            })
            .from(userTable)
            .where(eq(userTable.id, userId))
            .for("update");
          if (!before) throw new Error("Self-profile user is unavailable");
          const result = await update<T>(input);
          if (!result) return { result, auditFailed: false };
          const [after] = await tx
            .select({
              name: userTable.name,
              locale: userTable.locale,
              image: userTable.image,
            })
            .from(userTable)
            .where(eq(userTable.id, userId))
            .limit(1);
          if (!after) throw new Error("Self-profile user disappeared");
          const changedFields = (["name", "locale", "image"] as const).filter(
            (field) => before[field] !== after[field],
          );
          if (changedFields.length === 0) return { result, auditFailed: false };
          const [person] = await tx
            .select({
              id: personTable.id,
              side: personTable.side,
              active: personTable.active,
            })
            .from(personTable)
            .where(eq(personTable.userId, userId))
            .limit(1);
          if (
            !person?.active ||
            person.side !== (profile.portal === "agent" ? "staff" : "customer")
          )
            throw new Error("Self-profile person is unavailable");
          const auditFailed = await appendAuditSavepoint(tx, {
            action: "user.profile_updated",
            actorId: userId,
            actorType: "person",
            actorIp: profile.actorIp,
            userAgent: profile.userAgent,
            traceId: profile.traceId,
            workspaceId: null,
            projectId: null,
            entityType: "user_profile",
            entityId: person.id,
            after: { changedFields },
          });
          return { result, auditFailed };
        };
        const existing = transactionStorage.getStore();
        if (existing) {
          const outcome = await write(existing, target.update.bind(target));
          if (outcome.auditFailed) profile.pendingAuditFailures += 1;
          return outcome.result;
        }
        const outcome = await base.transaction((txAdapter) =>
          write(currentTransaction(), txAdapter.update.bind(txAdapter)),
        );
        if (outcome.auditFailed) await notifyProfileAuditFailures(1);
        return outcome.result;
      }
      if (input.model === "account" && input.update.password !== undefined) {
        const selector = exactSelector(input.where, "id");
        if (!selector || typeof selector.value !== "string")
          throw new Error("Password update requires exact account selector");
        return runCredentialAdapterTransaction(base, async (txAdapter, tx) => {
          const [account] = await tx
            .select({ userId: importedSchema.accountTable.userId })
            .from(importedSchema.accountTable)
            .where(eq(importedSchema.accountTable.id, selector.value as string))
            .limit(1);
          if (account)
            await tx
              .select({ id: userTable.id })
              .from(userTable)
              .where(eq(userTable.id, account.userId))
              .for("update");
          const result = await txAdapter.update<T>(input);
          let auditFailures = 0;
          if (account && result) {
            await tx
              .delete(verificationTable)
              .where(
                and(
                  eq(verificationTable.value, account.userId),
                  like(
                    verificationTable.identifier,
                    `${RESET_IDENTIFIER_PREFIX}%`,
                  ),
                ),
              );
            // Password change ends connected apps; a failed revoke rolls the change back.
            auditFailures = (
              await revokeAllGrantsForUserIn(
                tx,
                account.userId,
                "password_change",
              )
            ).auditFailures;
          }
          return { result, auditFailures };
        });
      }
      if (input.model !== "apikey") {
        return target.update<T>(input);
      }
      const updatesExpiry = input.update.expiresAt !== undefined;
      if (
        input.update.enabled !== false &&
        input.update.permissions === undefined &&
        !updatesExpiry
      ) {
        return target.update<T>(input);
      }
      const selector = exactSelector(input.where, "id");
      if (!selector || typeof selector.value !== "string") {
        markCredentialMutationFailure(
          new Error("Unexpected Better Auth API-key update selector"),
        );
        throw new Error("Unexpected Better Auth API-key update selector");
      }
      return runCredentialAdapterTransaction(base, async (txAdapter, tx) => {
        const [before] = await tx
          .select()
          .from(apikeyTable)
          .where(eq(apikeyTable.id, selector.value as string))
          .for("update");
        const now = new Date();
        const expiryExtensionAfterExpiry =
          before?.expiresAt !== null &&
          before?.expiresAt !== undefined &&
          before.expiresAt <= now &&
          input.update.expiresAt instanceof Date &&
          input.update.expiresAt > now;
        const expiryAuditFailures =
          before && expiryExtensionAfterExpiry
            ? await invalidatePendingActionsForCredential(
                tx,
                { type: "api_key", id: before.id },
                now,
              )
            : 0;
        const result = await txAdapter.update<T>(input);
        if (input.update.enabled === false) {
          const auditFailures =
            expiryAuditFailures +
            (before
              ? await invalidatePendingActionsForCredential(tx, {
                  type: "api_key",
                  id: before.id,
                })
              : 0);
          return { result, auditFailures };
        }

        let auditFailures = expiryAuditFailures;
        if (before && input.update.permissions !== undefined) {
          const pendingRows = await tx
            .select()
            .from(pendingActionTable)
            .where(
              and(
                eq(pendingActionTable.credentialType, "api_key"),
                eq(pendingActionTable.credentialId, before.id),
                eq(pendingActionTable.state, "pending"),
              ),
            )
            .orderBy(pendingActionTable.id)
            .for("update");
          const permissionsAfter =
            typeof input.update.permissions === "string"
              ? input.update.permissions
              : null;
          for (const row of pendingRows) {
            if (row.credentialType !== "api_key") continue;
            const requiredAccessInput = {
              origin: row.origin,
              requestedByPersonId: row.requestedByPersonId,
              credentialType: "api_key" as const,
              credentialId: row.credentialId,
              action: row.action,
              targetType: row.targetType,
              targetIds: row.targetIds,
              routeKey: row.routeKey,
              workspaceId: row.workspaceId,
              projectId: row.projectId,
              organisationId: row.organisationId,
              confirmationRequired: row.confirmationRequired,
              payload: row.payload,
              payloadHash: row.payloadHash,
              targetVersions: row.targetVersions,
            };
            const beforeDecision = await evaluateActionRequiredAccess(
              tx,
              requiredAccessInput,
              {
                apiKeyPermissions: before.permissions,
                ignoreTemporaryMcpGatesForLifecycleInvalidation: true,
              },
            );
            if (!beforeDecision.allowed) continue;
            const afterDecision = await evaluateActionRequiredAccess(
              tx,
              requiredAccessInput,
              {
                apiKeyPermissions: permissionsAfter,
                ignoreTemporaryMcpGatesForLifecycleInvalidation: true,
              },
            );
            const reason =
              afterDecision.failure === "reach"
                ? "reach_lost"
                : afterDecision.failure === "capability"
                  ? "capability_removed"
                  : undefined;
            if (reason) {
              auditFailures += await invalidatePendingActionForReason(
                tx,
                row.id,
                reason,
                new Date(),
              );
            }
          }
        }
        return { result, auditFailures };
      });
    },
    // Better Auth's /revoke-other-sessions deletes one row per other session, so a caller with
    // no other session makes no delete call. It always lists the user's sessions first; that
    // read is where "sign out everywhere" ends the connected apps, whatever rows follow.
    findMany: async (input) => {
      const state = explicitMutationStorage.getStore();
      const userSelector = input.where?.find(
        (w) => w.field === "userId" && w.operator === undefined,
      );
      if (
        state?.route === "/revoke-other-sessions" &&
        input.model === "session" &&
        typeof userSelector?.value === "string" &&
        !state.otherSessionGrantsRevoked
      ) {
        state.otherSessionGrantsRevoked = true;
        const userId = userSelector.value;
        await runCredentialAdapterTransaction(base, async (_txAdapter, tx) => ({
          result: undefined,
          auditFailures: (
            await revokeAllGrantsForUserIn(tx, userId, "sign_out_everywhere")
          ).auditFailures,
        }));
      }
      return target.findMany(input);
    },
    delete: async (input) => {
      const state = explicitMutationStorage.getStore();
      if (state?.kind === "api_key" && input.model === "apikey") {
        const selector = exactSelector(input.where, "id");
        if (!selector || typeof selector.value !== "string") {
          markCredentialMutationFailure(
            new Error("Unexpected Better Auth API-key delete selector"),
          );
          throw new Error("Unexpected Better Auth API-key delete selector");
        }
        return runCredentialAdapterTransaction(base, async (txAdapter, tx) => {
          const [before] = await tx
            .select({ id: apikeyTable.id })
            .from(apikeyTable)
            .where(eq(apikeyTable.id, selector.value as string))
            .for("update");
          const result = await txAdapter.delete(input);
          const auditFailures = before
            ? await invalidatePendingActionsForCredential(tx, {
                type: "api_key",
                id: before.id,
              })
            : 0;
          return { result, auditFailures };
        });
      }

      if (isExplicitSessionMutation(state) && input.model === "session") {
        const tokenSelector = exactSelector(input.where, "token");
        const idSelector = exactSelector(input.where, "id");
        const selector = tokenSelector ?? idSelector;
        if (!selector || typeof selector.value !== "string") {
          markCredentialMutationFailure(
            new Error("Unexpected Better Auth session delete selector"),
          );
          throw new Error("Unexpected Better Auth session delete selector");
        }
        return runCredentialAdapterTransaction(base, async (txAdapter, tx) => {
          const now = new Date();
          const condition =
            selector.field === "token"
              ? eq(sessionTable.token, selector.value as string)
              : eq(sessionTable.id, selector.value as string);
          const revokedRows = await sessionRowsQuery(tx, condition);
          const result = await txAdapter.delete(input);
          let auditFailures = 0;
          for (const row of revokedRows) {
            auditFailures += await invalidatePendingActionsForCredential(
              tx,
              { type: "session", id: row.id },
              now,
            );
          }
          // The findMany hook ran before the sessions went; a consent bound by one of them in
          // between needs a second sweep, now that the other sessions are gone.
          if (state?.route === "/revoke-other-sessions")
            for (const userId of new Set(revokedRows.map((r) => r.userId)))
              auditFailures += (
                await revokeAllGrantsForUserIn(
                  tx,
                  userId,
                  "sign_out_everywhere",
                )
              ).auditFailures;
          return { result, auditFailures };
        });
      }
      return target.delete(input);
    },
    deleteMany: async (input) => {
      const state = explicitMutationStorage.getStore();
      if (isExplicitSessionMutation(state) && input.model === "session") {
        const userSelector = exactSelector(input.where, "userId");
        const tokenSelector = exactInSelector(input.where, "token");
        if (!userSelector && !tokenSelector) {
          markCredentialMutationFailure(
            new Error("Unexpected Better Auth session deleteMany selector"),
          );
          throw new Error("Unexpected Better Auth session deleteMany selector");
        }
        return runCredentialAdapterTransaction(base, async (txAdapter, tx) => {
          const now = new Date();
          const condition = userSelector
            ? eq(sessionTable.userId, userSelector.value as string)
            : inArray(sessionTable.token, tokenSelector?.value as string[]);
          const revokedRows = await sessionRowsQuery(tx, condition);
          const result = await txAdapter.deleteMany(input);
          let auditFailures = 0;
          for (const row of revokedRows) {
            auditFailures += await invalidatePendingActionsForCredential(
              tx,
              { type: "session", id: row.id },
              now,
            );
          }
          // Sign out everywhere ends connected apps; ordinary sign-out and single-session
          // revocation never reach this branch with these routes.
          if (state?.route === "/revoke-sessions")
            for (const userId of new Set(
              userSelector
                ? [userSelector.value as string]
                : revokedRows.map((r) => r.userId),
            ))
              auditFailures += (
                await revokeAllGrantsForUserIn(
                  tx,
                  userId,
                  "sign_out_everywhere",
                )
              ).auditFailures;
          return { result, auditFailures };
        });
      }
      return target.deleteMany(input);
    },
  };
}
