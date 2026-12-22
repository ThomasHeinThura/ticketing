import { createHash } from "node:crypto";
import { createId } from "@paralleldrive/cuid2";
import type { ResolvedIdentity } from "@taskdesk/permissions";
import { and, eq, gt } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { appendAuditLog } from "../audit/audit-writer";
import db, { schema } from "../database";
import { enqueueOutboxEvent } from "../events/outbox";
import { retryIdentityGrantClosure } from "../identity/grant-closure-retry";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../instance/observability/audit-failure-notifier";
import { recordAuditWriteFailure } from "../instance/observability/runtime";
import { dbNowUtc } from "../utils/db-time";
import {
  lockPendingActionLifecycle,
  pendingActionEventScope,
} from "./lifecycle-invalidation";
import { evaluateActionRequiredAccess } from "./required-access";
import {
  type PendingActionTransaction,
  toPublicPendingAction,
} from "./service";

export type ClickDeletionApprovalInput = {
  id: string;
  requesterPersonId: string;
  userId: string;
  sessionId: string;
  traceId: string;
  typedCount?: string;
  /** Exact target name for typed-name registered deletions (project, workspace). */
  typedName?: string;
  stepUpToken?: string;
};

/**
 * The current, locked facts of one registered deletion target. `version` is a deterministic
 * fingerprint of the row(s) the deletion depends on; any later change invalidates approval.
 */
export type RegisteredDeletionLoaded<
  WorkspaceId extends string | null = string,
> = {
  id: string;
  workspaceId: WorkspaceId;
  projectId: string | null;
  organisationId: string | null;
  /** Human name; for typed-name targets the exact text the approver must type. */
  name: string;
  /** Request-time summary for the approval screen (names only; no secrets). */
  summary: Record<string, unknown>;
  /** Row facts for the route policy's `orOwner` branch (a delete-own capability needs the row's person). */
  rowFacts?: { personId?: string | null; createdBy?: string | null };
  version: string;
};

export type RegisteredDeletionEffect = {
  /** Side effects that must only run once the approval transaction has committed. */
  afterCommit?: () => Promise<void>;
};

/** Current authorization facts only; deliberately contains no mutation fingerprint or summary. */
export type RegisteredDeletionReadScope = {
  id: string;
  workspaceId: string | null;
  projectId: string | null;
  organisationId: string | null;
  rowFacts?: { personId?: string | null; createdBy?: string | null };
  summary?: Record<string, unknown>;
};

/**
 * One legacy direct-delete route moved behind the pending-action flow. Definitions live in their
 * feature module; `deletion-targets.ts` holds the registry and the generic request/approval code.
 */
export type RegisteredDeletionTarget<
  Loaded extends RegisteredDeletionLoaded<
    string | null
  > = RegisteredDeletionLoaded,
> = {
  targetType: string;
  routeKey: string;
  /** Must equal `requiredConfirmation()` for this target type (payload.ts). */
  confirmation: "click" | "typed_name" | "typed_name_step_up";
  /** Refuse API-key origins at request time as well as through the route policy. */
  sessionOnly: boolean;
  notFound: string;
  /**
   * Registered route whose project-scoped policy governs targets that load with a `projectId`;
   * `routeKey`'s policy then governs only the project-less (workspace) targets. For rows that
   * are owned either by a workspace or by one project (project-scoped automations).
   */
  projectPolicyRouteKey?: string;
  /** Load and lock the target in the module's own lock order; undefined when gone/out of scope. */
  load: (
    tx: PendingActionTransaction,
    id: string,
  ) => Promise<Loaded | undefined>;
  /**
   * Read-only current target projection for GET views. It must not take row/serialization
   * locks, run deletion blockers, or spend proof. The approval/request path always uses `load`.
   */
  readScope?: (
    tx: PendingActionTransaction,
    id: string,
  ) => Promise<RegisteredDeletionReadScope | undefined>;
  /**
   * Extra reach a target needs beyond its route policy (customer invitations: the caller must
   * reach the organisation). False answers like a missing target (404), at request and at
   * execution.
   */
  callerReaches?: (
    tx: PendingActionTransaction,
    loaded: RegisteredDeletionReadScope,
    identity: ResolvedIdentity,
  ) => Promise<boolean>;
  /** Domain refusals (e.g. a non-empty column) raised at request time and again at execution. */
  assertDeletable?: (
    tx: PendingActionTransaction,
    loaded: Loaded,
  ) => Promise<void>;
  execute: (
    tx: PendingActionTransaction,
    context: {
      row: typeof schema.pendingActionTable.$inferSelect;
      loaded: Loaded;
      identity: ResolvedIdentity;
      input: ClickDeletionApprovalInput;
    },
  ) => Promise<RegisteredDeletionEffect>;
};

/** A heterogeneous registry may contain ordinary tenant targets or null-scope self targets. */
export type RuntimeRegisteredDeletionTarget =
  | RegisteredDeletionTarget<RegisteredDeletionLoaded<string>>
  | RegisteredDeletionTarget<RegisteredDeletionLoaded<null>>;

/** SHA-256 over a JSON-stable value: object keys are sorted before hashing. */
export function registeredDeletionFingerprint(value: unknown): string {
  const stable = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(stable);
    if (input && typeof input === "object" && !(input instanceof Date))
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, entry]) => [key, stable(entry)]),
      );
    if (input instanceof Date) return input.toISOString();
    return input;
  };
  return createHash("sha256")
    .update(JSON.stringify(stable(value)))
    .digest("hex");
}
/**
 * PA-6 step 2: an approver who lost access since requesting (deactivated, demoted, or whose own
 * session no longer has the route's reach or capability) gets 404, indistinguishable from an
 * unreachable action; the row is still `invalidated` with its reason. Everything else that
 * invalidates (a revoked or narrowed originating API key, a version change, a scope change) is
 * a change to what was approved: `409 pending_action_target_changed`.
 */
export function invalidatedApprovalError(
  approverLostAccess: boolean,
): HTTPException {
  return approverLostAccess
    ? new HTTPException(404, { message: "Pending action unavailable" })
    : new HTTPException(409, { message: "pending_action_target_changed" });
}

export async function approveClickDeletion<Result>(
  input: ClickDeletionApprovalInput,
  executor: {
    targetType: string;
    routeKey: string;
    action?: "delete" | "bulk_delete" | "purge" | "mcp_destructive";
    confirmation?: readonly string[];
    confirm?: (
      tx: PendingActionTransaction,
      row: typeof schema.pendingActionTable.$inferSelect,
      input: ClickDeletionApprovalInput,
    ) => Promise<{
      supplied: Record<string, unknown>;
      stepUpTokenId?: string;
      denied?: "step_up_required" | "step_up_expired";
      recordConsumedAudit?: () => Promise<void>;
    }>;
    summaryResult?: (result: Result) => unknown;
    /** Extra serialization fence that must precede the pending-action lifecycle lock. */
    beforeLock?: (tx: PendingActionTransaction) => Promise<void>;
    execute: (
      tx: PendingActionTransaction,
      row: typeof schema.pendingActionTable.$inferSelect,
      input: ClickDeletionApprovalInput,
    ) => Promise<Result>;
    /** Retry only the transaction; committed follow-ups must never repeat execution. */
    retryGrantClosure?: boolean;
    afterCommit?: (result: Result) => Promise<void>;
  },
) {
  let auditFailure = false;
  let approverLostAccess = false;
  let executionResult: Result | undefined;
  let confirmation: {
    supplied: Record<string, unknown>;
    stepUpTokenId?: string;
    denied?: "step_up_required" | "step_up_expired";
    recordConsumedAudit?: () => Promise<void>;
  } = { supplied: { click: true } };
  const transact = () =>
    db.transaction(async (tx) => {
      approverLostAccess = false;
      await executor.beforeLock?.(tx);
      await lockPendingActionLifecycle(tx);
      const [row] = await tx
        .select()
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
        .for("update")
        .limit(1);
      if (!row)
        throw new HTTPException(404, { message: "Pending action not found" });
      if (row.state !== "pending")
        throw new HTTPException(409, { message: "pending_action_not_pending" });
      if (
        row.action !== (executor.action ?? "delete") ||
        row.targetType !== executor.targetType ||
        row.routeKey !== executor.routeKey ||
        !(executor.confirmation ?? ["click"]).includes(row.confirmationRequired)
      )
        throw new HTTPException(409, {
          message: "pending_action_kind_unsupported",
        });
      const [actor] = await tx
        .select({
          userId: schema.personTable.userId,
          active: schema.personTable.active,
          side: schema.personTable.side,
          name: schema.userTable.name,
          banned: schema.userTable.banned,
        })
        .from(schema.personTable)
        .innerJoin(
          schema.userTable,
          eq(schema.userTable.id, schema.personTable.userId),
        )
        .where(eq(schema.personTable.id, input.requesterPersonId))
        // FOR SHARE blocks concurrent person/user updates and deletes (deactivation/banning)
        // while staying compatible with FK FOR KEY SHARE checks from concurrent writers.
        .for("share")
        .limit(1);
      const [session] = await tx
        .select({ id: schema.sessionTable.id })
        .from(schema.sessionTable)
        .where(
          and(
            eq(schema.sessionTable.id, input.sessionId),
            eq(schema.sessionTable.userId, input.userId),
            eq(schema.sessionTable.portal, "agent"),
            gt(schema.sessionTable.expiresAt, dbNowUtc()),
          ),
        )
        .for("update")
        .limit(1);
      if (!session || !actor || actor.userId !== input.userId)
        throw new HTTPException(403, { message: "Forbidden" });
      const now = new Date();
      const transition = async (
        state: "executed" | "expired" | "invalidated",
        reason?: string,
      ) => {
        const [updated] = await tx
          .update(schema.pendingActionTable)
          .set({
            state,
            invalidationReason: reason ?? null,
            decidedByPersonId: input.requesterPersonId,
            decisionSessionId: input.sessionId,
            decidedAt: now,
            ...(state === "executed"
              ? {
                  executedAt: now,
                  confirmationSupplied: confirmation.supplied,
                  stepUpTokenId: confirmation.stepUpTokenId ?? null,
                  ...(executor.summaryResult && executionResult !== undefined
                    ? {
                        payloadSummary: {
                          ...(row.payloadSummary &&
                          typeof row.payloadSummary === "object" &&
                          !Array.isArray(row.payloadSummary)
                            ? row.payloadSummary
                            : {}),
                          result: executor.summaryResult(executionResult),
                        },
                      }
                    : {}),
                }
              : {}),
          })
          .where(
            and(
              eq(schema.pendingActionTable.id, row.id),
              eq(schema.pendingActionTable.state, "pending"),
            ),
          )
          .returning();
        if (!updated)
          throw new HTTPException(409, {
            message: "pending_action_not_pending",
          });
        const events =
          state === "executed"
            ? (["pending_action.decided", "pending_action.executed"] as const)
            : (["pending_action.decided"] as const);
        const organisationWasPurged =
          state === "executed" &&
          row.action === "purge" &&
          row.targetType === "organisation" &&
          row.routeKey === "POST /api/instance/purge";
        for (const kind of events) {
          await enqueueOutboxEvent(tx, {
            id: `evt_${createId()}`,
            kind,
            occurredAt: now.toISOString(),
            actor: {
              type: "person",
              id: input.requesterPersonId,
              name: actor.name,
            },
            scope: pendingActionEventScope(row),
            payload:
              kind === "pending_action.executed"
                ? {
                    pendingActionId: row.id,
                    action: row.action,
                    targetIds: row.targetIds,
                    outcome: "executed",
                  }
                : {
                    key: row.id,
                    url: `/dashboard/settings/account/pending-actions/${row.id}`,
                    pendingActionId: row.id,
                    outcome: state === "executed" ? "approved" : state,
                    ...(reason ? { invalidationReason: reason } : {}),
                  },
            causationId: null,
            depth: 0,
            originAutomationId: null,
          });
          try {
            await tx.transaction((auditTx) =>
              appendAuditLog(auditTx, {
                actorId: input.requesterPersonId,
                actorType: "person",
                traceId: input.traceId,
                workspaceId: row.workspaceId,
                projectId: row.projectId,
                // The purge audit is a retained tombstone. Its organisation FK
                // becomes NULL when the target organisation is removed.
                organisationId: organisationWasPurged
                  ? null
                  : row.organisationId,
                action: kind,
                entityType: "pending_action",
                entityId: row.id,
                before: { state: "pending" },
                after: {
                  state,
                  ...(reason ? { invalidationReason: reason } : {}),
                },
              }),
            );
          } catch {
            auditFailure = true;
          }
        }
        return updated;
      };
      if (!actor.active || actor.side !== "staff" || actor.banned) {
        approverLostAccess = true;
        return transition(
          "invalidated",
          !actor.active ? "requester_deactivated" : "capability_removed",
        );
      }
      if (row.expiresAt <= now) return transition("expired");
      // Original API-key ceiling and current human session must independently permit every stored target.
      const originalAccess = await evaluateActionRequiredAccess(tx, row, {
        existingPendingAction: true,
        lockRecordsHierarchy: true,
      });
      const sessionAccess = await evaluateActionRequiredAccess(
        tx,
        {
          ...row,
          credentialType: "session",
          credentialId: session.id,
        },
        { lockRecordsHierarchy: true },
      );
      const refused = !originalAccess.allowed
        ? originalAccess
        : !sessionAccess.allowed
          ? sessionAccess
          : undefined;
      if (refused) {
        const reason =
          refused.failure === "credential"
            ? "credential_revoked"
            : refused.failure === "reach"
              ? "reach_lost"
              : refused.failure === "capability"
                ? "capability_removed"
                : refused.failure === "target_version"
                  ? "version_changed"
                  : "scope_changed";
        // The approver's own session (or the session that originated the request) lost reach
        // or capability: PA-6 step 2. A narrowed originating API key is not the approver.
        approverLostAccess =
          (refused === sessionAccess || row.credentialType === "session") &&
          (refused.failure === "reach" || refused.failure === "capability");
        return transition("invalidated", reason);
      }
      if (executor.confirm)
        confirmation = await executor.confirm(tx, row, input);
      if (confirmation.denied) return row;
      executionResult = await executor.execute(tx, row, input);
      await confirmation.recordConsumedAudit?.();
      return transition("executed");
    });
  const result = executor.retryGrantClosure
    ? await retryIdentityGrantClosure(transact)
    : await transact();
  if (auditFailure) {
    recordAuditWriteFailure("pending_action_decision");
    await notifyCurrentInstanceAdminsOfAuditFailure("pending_action_decision");
  }
  if (confirmation.denied)
    throw new HTTPException(403, { message: confirmation.denied });
  if (result.state === "invalidated")
    throw invalidatedApprovalError(approverLostAccess);
  if (
    result.state === "executed" &&
    executionResult !== undefined &&
    executor.afterCommit
  )
    await executor.afterCommit(executionResult);
  return { ...(await toPublicPendingAction(result)), executionResult };
}
