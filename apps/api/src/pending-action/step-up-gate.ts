import { appendPendingActionStepUpAudit } from "../auth/step-up-audit";
import { consumePendingActionProof } from "../auth/step-up-service";
import db from "../database";
import type { Executor, Transaction } from "../database/executor";
import { isSecurityConfirmationRequired } from "../feature-flag/enforce";

/**
 * Returns whether `feature.security_confirmation` requires step-up verification for a
 * pending action in its workspace (or instance, when `workspaceId` is null).
 * Fails closed (`true`) if the flag state cannot be read.
 */
export async function isPendingActionStepUpRequired(
  row: { workspaceId: string | null; confirmationRequired: string },
  executor: Executor = db,
): Promise<boolean> {
  if (
    row.confirmationRequired !== "typed_name_step_up" &&
    row.confirmationRequired !== "typed_count_step_up"
  ) {
    return false;
  }
  return isSecurityConfirmationRequired(
    row.workspaceId
      ? { level: "workspace", workspaceId: row.workspaceId }
      : { level: "instance" },
    executor,
  );
}

/**
 * Verifies a pending-action step-up token when `feature.security_confirmation` is on, or
 * waives it cleanly when the feature flag resolves off while recording the waiver metadata.
 */
export async function confirmPendingActionStepUp(
  tx: Transaction,
  params: {
    row: {
      id: string;
      workspaceId: string | null;
      confirmationRequired: string;
    };
    stepUpToken?: string;
    requesterPersonId: string;
    sessionId: string;
    userId: string;
    traceId?: string;
    baseSupplied: Record<string, unknown>;
    /**
     * Defer `auth.step_up_consumed` until after execution acquires later project/work-item locks,
     * keeping the global audit-chain lock at the end of the lock order within the same transaction.
     */
    deferConsumedAudit?: boolean;
  },
): Promise<{
  supplied: Record<string, unknown>;
  stepUpTokenId?: string;
  denied?: "step_up_required" | "step_up_expired";
  recordConsumedAudit?: () => Promise<void>;
}> {
  if (!(await isPendingActionStepUpRequired(params.row, tx))) {
    return {
      supplied: { ...params.baseSupplied, stepUpWaivedByFeatureFlag: true },
    };
  }
  const proof = await consumePendingActionProof(tx, {
    token: params.stepUpToken ?? "",
    personId: params.requesterPersonId,
    sessionId: params.sessionId,
    userId: params.userId,
    pendingActionId: params.row.id,
  });
  if (!proof) {
    await appendPendingActionStepUpAudit(tx, {
      action: "auth.step_up_denied",
      actorId: params.userId,
      personId: params.requesterPersonId,
      pendingActionId: params.row.id,
      traceId: params.traceId,
    });
    return {
      supplied: {},
      denied: params.stepUpToken ? "step_up_expired" : "step_up_required",
    };
  }
  const recordConsumedAudit = () =>
    appendPendingActionStepUpAudit(tx, {
      action: "auth.step_up_consumed",
      actorId: params.userId,
      personId: params.requesterPersonId,
      pendingActionId: params.row.id,
      traceId: params.traceId,
    });
  if (!params.deferConsumedAudit) await recordConsumedAudit();
  return {
    supplied: { ...params.baseSupplied, stepUp: true },
    stepUpTokenId: proof.id,
    ...(params.deferConsumedAudit ? { recordConsumedAudit } : {}),
  };
}
