import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
  Input,
  Label,
  LoadingStatus,
  SegmentedOtpInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Spinner,
  useDelayedPending,
} from "@taskdesk/ui";
import { ShieldAlert, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import PageTitle from "@/components/page-title";
import { parseAttachmentDeletionSummary } from "@/components/pending-action/attachment-deletion-summary";
import { parseCommentDeletionSummary } from "@/components/pending-action/comment-deletion-summary";
import { parseImportChunkSummary } from "@/components/pending-action/import-chunk-summary";
import { parseImportRunSummary } from "@/components/pending-action/import-run-summary";
import {
  type Body,
  roleRefusalOf,
  roleRefusalText,
} from "@/components/settings/roles/role-refusal";
import {
  getCurrentFactorStatus,
  getInstanceUser,
  type StepUpMethod,
} from "@/fetchers/god-mode/instance-users";
import {
  approveOwnPendingAction,
  cancelOwnPendingAction,
  createPendingActionProof,
  getOwnPendingAction,
  type OwnPendingAction,
  PendingActionRefusal,
  PendingActionStepUpError,
  sendPendingActionEmailOtp,
} from "@/fetchers/pending-actions";
import { instanceUsersKey } from "@/hooks/queries/god-mode/use-instance-users";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import {
  DEFAULT_RATE_LIMIT_SECONDS,
  isEmailChallengeExpired,
  resolveEmailChallengeExpiresAtMs,
  useEmailChallenge,
} from "@/hooks/use-email-challenge";
import { useIntentLifecycle } from "@/hooks/use-intent-lifecycle";
import { useOtpCooldown } from "@/hooks/use-otp-cooldown";
import { HttpError } from "@/lib/http-error";
import { routes } from "@/lib/routes";
import type { HistoryTarget } from "@/query-client/settings-history-key";
import type Task from "@/types/task";
import {
  PENDING_ACTION_TARGET_QUERY_PREFIXES,
  pendingActionLabelKey,
} from "./pending-action-label";
import { registeredDeletionTarget } from "./registered-deletion-targets";

/**
 * Deletions that moved behind the pending-action flow (registered targets). Their summary
 * carries the target `name`; the server selects click, typed name, or typed name with step-up.
 */
/** Registered-target cache prefixes that an approved deletion makes stale. */
const REGISTERED_DELETION_QUERY_KEYS = [
  "projects",
  "workspaces",
  "workspace",
  "workspace-roles",
  "workspace-invites",
  "workspace-users",
  "active-workspace-users",
  "labels",
  "project-labels",
  "columns",
  "canned-responses",
  "tasks",
  "api-keys",
  "custom-fields",
  "teams",
  "team",
  "service-management",
  "time-tracking",
  "webhooks",
  "automations",
  "kb",
  "agile",
  "reports",
  "pages",
  // S3 Overview: milestones, prerequisites and document links (all registered deletions).
  "project-overview",
] as const;

/** The Kaneo task page: `/dashboard/workspace/:workspaceId/project/:projectId/task/:taskId`. */
const TASK_PAGE_PATH =
  /^\/dashboard\/workspace\/([^/]+)\/project\/([^/]+)\/task\/([^/]+)\/?$/;

/** The canonical work-item page: `/agent/work-items/:key`. */
const CANONICAL_PAGE_PATH = /^\/agent\/work-items\/([^/]+)\/?$/;

function summaryRows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (row): row is Record<string, unknown> =>
          row !== null && typeof row === "object" && !Array.isArray(row),
      )
    : [];
}

type OrganisationPurgeImpact = {
  organisations: number;
  projects: number;
  people: number;
  workItems: number;
  comments: number;
  submissions: number;
  attachments: number;
  storageObjectsQueued: number;
};

type HardPurgeSummary = {
  targetType: "work_item" | "project" | "organisation";
  label: string;
  workItems: number;
  comments: number;
  attachments: number;
  organisationImpact?: OrganisationPurgeImpact;
};

function isHardPurgeTargetType(
  value: string,
): value is HardPurgeSummary["targetType"] {
  return (
    value === "work_item" || value === "project" || value === "organisation"
  );
}

function parseHardPurgeSummary(action: {
  action: string;
  targetType: string;
  targetIds: string[];
  summary: Record<string, unknown> | undefined;
}): HardPurgeSummary | null {
  if (
    action.action !== "purge" ||
    !isHardPurgeTargetType(action.targetType) ||
    action.targetIds.length !== 1 ||
    !action.summary ||
    action.summary.targetType !== action.targetType ||
    action.summary.targetId !== action.targetIds[0] ||
    action.summary.legalHold !== "none" ||
    action.summary.retention !== "soft_deleted" ||
    typeof action.summary.label !== "string" ||
    action.summary.label.trim().length === 0
  )
    return null;
  const safeCount = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? value
      : null;
  const workItems = safeCount(action.summary.workItems);
  const comments = safeCount(action.summary.comments);
  const attachments = safeCount(action.summary.attachments);
  if (workItems === null || comments === null || attachments === null)
    return null;

  if (action.targetType !== "organisation") {
    return {
      targetType: action.targetType,
      label: action.summary.label,
      workItems,
      comments,
      attachments,
    };
  }

  const raw = action.summary.impact;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const count = (key: keyof OrganisationPurgeImpact) =>
    safeCount((raw as Record<string, unknown>)[key]);
  const organisationImpact = {
    organisations: count("organisations"),
    projects: count("projects"),
    people: count("people"),
    workItems: count("workItems"),
    comments: count("comments"),
    submissions: count("submissions"),
    attachments: count("attachments"),
    storageObjectsQueued: count("storageObjectsQueued"),
  };
  if (Object.values(organisationImpact).some((value) => value === null))
    return null;
  return {
    targetType: "organisation",
    label: action.summary.label,
    workItems,
    comments,
    attachments,
    organisationImpact: organisationImpact as OrganisationPurgeImpact,
  };
}

/** The i18n key that explains a failed approval attempt (proof or approve step). */
export function approvalErrorKey(
  cause: unknown,
  isRegisteredTypedName: boolean,
): string {
  if (cause instanceof PendingActionRefusal) {
    const workspaceAccessMessages: Record<string, string> = {
      rank_guard: "pendingActions:workspaceAccess.rankChanged",
      beyond_own_authority: "pendingActions:workspaceAccess.authorityChanged",
      owner_role_not_assignable:
        "pendingActions:workspaceAccess.ownerRoleUnavailable",
      workspace_role_not_found:
        "pendingActions:workspaceAccess.roleUnavailable",
      workspace_user_already_member:
        "pendingActions:workspaceAccess.alreadyMember",
      workspace_invitation_already_pending:
        "pendingActions:workspaceAccess.invitationAlreadyPending",
      workspace_invitation_limit_reached:
        "pendingActions:workspaceAccess.invitationLimitReached",
      target_user_not_found: "pendingActions:workspaceAccess.userUnavailable",
      guest_invitation_forbidden:
        "pendingActions:workspaceAccess.guestInvitationForbidden",
      disposable_invitation_email:
        "pendingActions:workspaceAccess.disposableEmail",
    };
    return (
      workspaceAccessMessages[cause.code] ?? "pendingActions:approvalFailed"
    );
  }
  const status = cause instanceof HttpError ? cause.status : undefined;
  if (status === 400)
    return isRegisteredTypedName
      ? "pendingActions:registered.nameMismatch"
      : "pendingActions:emailMismatch";
  if (status === 429)
    return cause instanceof PendingActionStepUpError &&
      cause.code === "invitation_rate_limited"
      ? "pendingActions:workspaceAccess.rateLimited"
      : "pendingActions:rateLimited";
  if (status === 403)
    return cause instanceof HttpError && cause.message === "step_up_unavailable"
      ? "pendingActions:stepUp.proofRejected"
      : "pendingActions:stepUp.forbidden";
  if (status === 409) return "pendingActions:staleApproval";
  return "pendingActions:approvalFailed";
}

type ApprovedAction = { state?: unknown };

function retryAfterFromError(cause: unknown): number | null {
  if (
    !cause ||
    typeof cause !== "object" ||
    !("retryAfterSeconds" in cause) ||
    typeof cause.retryAfterSeconds !== "number"
  )
    return null;
  return Number.isFinite(cause.retryAfterSeconds) && cause.retryAfterSeconds > 0
    ? Math.min(Math.ceil(cause.retryAfterSeconds), 86_400)
    : null;
}

const pendingActionApprovalMutationKey = (id: string) =>
  ["me", "pending-action", "approve", id] as const;

export type PendingActionApprovalProps = {
  id: string;
  /** `page` is the profile route; `dialog` renders inside a Kaneo Dialog on the current screen. */
  layout: "page" | "dialog";
  /** Dialog only: the approval reached `executed`; the host closes itself. */
  onExecuted?: () => void;
  /** Dialog only: the pending action was cancelled; the host closes itself. */
  onCancelled?: () => void;
};

export function PendingActionApproval({
  id,
  layout,
  onExecuted,
  onCancelled,
}: PendingActionApprovalProps) {
  const { i18n, t } = useTranslation();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { data: activeWorkspace } = useActiveWorkspace();
  const isDialog = layout === "dialog";
  const [typedName, setTypedName] = useState("");
  const [typedCount, setTypedCount] = useState("");
  const [secret, setSecret] = useState("");
  const [method, setMethod] = useState<StepUpMethod>("password");
  const [resendCooldown, setResendCooldown, getRemainingCooldown] =
    useOtpCooldown();
  const { emailChallenge, setEmailChallenge, activeEmailChallenge } =
    useEmailChallenge(setSecret);
  const [sendingEmailCode, setSendingEmailCode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const sendingEmailCodeRef = useRef(false);
  const submittingRef = useRef(false);
  const intent = id;
  const actionLifecycle = useIntentLifecycle(intent, () => {
    sendingEmailCodeRef.current = false;
    submittingRef.current = false;
    setSendingEmailCode(false);
    setSubmitting(false);
    setResendCooldown(0);
    setTypedName("");
    setTypedCount("");
    setSecret("");
    setEmailChallenge(null);
    setError(null);
    setNotice(null);
  });

  const action = useQuery({
    queryKey: ["me", "pending-action", id],
    queryFn: () => getOwnPendingAction(id),
  });
  const isUserDeactivation =
    action.data?.action === "delete" && action.data.targetType === "user";
  const isHardPurge = action.data?.action === "purge";
  const hardPurgeSummary = action.data
    ? parseHardPurgeSummary(action.data)
    : null;
  const hardPurgeRedacted = isHardPurge && hardPurgeSummary === null;
  const isHardPurgeTypedName =
    isHardPurge &&
    action.data?.confirmation === "typed_name_step_up" &&
    hardPurgeSummary !== null;
  const isOrganisationHardPurge =
    isHardPurge && action.data?.targetType === "organisation";
  const registeredTarget =
    action.data?.action === "delete"
      ? registeredDeletionTarget(action.data.targetType)
      : null;
  const needsStepUp =
    action.data?.stepUpRequired !== false &&
    (isUserDeactivation ||
      (registeredTarget !== null &&
        action.data?.confirmation === "typed_name_step_up") ||
      isHardPurgeTypedName ||
      action.data?.confirmation === "typed_count_step_up");
  // Release the detail observer on completion so the directory can refresh inactive users.
  const targetUserId =
    isUserDeactivation &&
    action.data?.approvalSupported &&
    action.data.state === "pending"
      ? action.data.targetIds[0]
      : undefined;
  const currentTarget = useQuery({
    queryKey: [...instanceUsersKey, "detail", targetUserId],
    queryFn: () => getInstanceUser(targetUserId as string),
    enabled: Boolean(targetUserId),
  });
  const factor = useQuery({
    queryKey: ["god-mode", "step-up-factor"],
    queryFn: getCurrentFactorStatus,
    staleTime: 15_000,
    enabled: Boolean(
      needsStepUp &&
        action.data?.approvalSupported &&
        action.data.state === "pending",
    ),
  });
  useEffect(() => {
    if (factor.data) {
      setMethod(factor.data.availableMethods[0] ?? "password");
      setSecret("");
    }
  }, [factor.data]);
  const nextApproveRequestId = useRef(0);
  // Keep sensitive stepUpToken payloads outside TanStack Query mutation state/meta while
  // binding each paused or in-flight call to its own immutable request slot.
  const pendingApprovalRequests = useRef(
    new Map<
      number,
      {
        payload: Parameters<typeof approveOwnPendingAction>[0];
        action: OwnPendingAction | undefined;
      }
    >(),
  );
  const approvalMutationKey = pendingActionApprovalMutationKey(id);
  const approvePendingForCurrent =
    useIsMutating({
      mutationKey: approvalMutationKey,
      exact: true,
    }) > 0;
  const approve = useMutation({
    mutationKey: approvalMutationKey,
    mutationFn: ({ requestId }: { id: string; requestId: number }) => {
      const entry = pendingApprovalRequests.current.get(requestId);
      if (!entry) throw new Error("No approval pending");
      return approveOwnPendingAction(entry.payload);
    },
    onSuccess: async (approved, variables) => {
      const nextState =
        approved &&
        typeof approved === "object" &&
        "state" in approved &&
        (approved.state === "executed" || approved.state === "expired") &&
        (!("id" in approved) ||
          approved.id === undefined ||
          approved.id === variables.id)
          ? approved.state
          : null;
      if (!nextState) return;
      const detailKey = ["me", "pending-action", variables.id] as const;
      await queryClient.cancelQueries?.({
        queryKey: detailKey,
        exact: true,
      });
      queryClient.setQueryData?.<OwnPendingAction>(detailKey, (current) =>
        !current || current.id !== variables.id
          ? current
          : { ...current, state: nextState },
      );
    },
    meta: {
      audits: {
        // An executed key deletion changes that key's History; read the confirmed action snapshot.
        targets: (
          variables: { id: string; requestId: number },
          approved: ApprovedAction | null | undefined,
        ): HistoryTarget[] => {
          const data =
            pendingApprovalRequests.current.get(variables.requestId)?.action ??
            action.data;
          if (
            approved?.state !== "executed" ||
            data?.action !== "delete" ||
            data.targetType !== "api_key"
          )
            return [];
          if (data.summary?.kind === "personal")
            return [{ kind: "self", audience: "staff", section: "apiKeys" }];
          const keyId = data.summary?.apiKeyId;
          if (
            data.summary?.kind !== "service" ||
            typeof keyId !== "string" ||
            data.targetIds.length !== 1 ||
            keyId !== data.targetIds[0] ||
            !data.targetWorkspaceId
          )
            return [];
          return [
            {
              kind: "entity",
              type: "service_api_key",
              id: keyId,
              scope: { kind: "workspace", workspaceId: data.targetWorkspaceId },
            },
          ];
        },
      },
    },
  });
  const cancel = useMutation({
    mutationFn: cancelOwnPendingAction,
  });

  const placeholderVisible = useDelayedPending(action.isLoading);
  if (
    !action.isError &&
    (action.isLoading || (placeholderVisible && action.data))
  ) {
    if (isDialog)
      return (
        <>
          <DialogHeader>
            <DialogTitle>
              {t("pendingActions:dynamic.pendingAction")}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel aria-busy="true">
            <LoadingStatus
              visible={placeholderVisible}
              label={t("common:empty.loading")}
            >
              <Skeleton
                className="h-32 w-full"
                style={{
                  visibility: placeholderVisible ? "visible" : "hidden",
                }}
              />
            </LoadingStatus>
          </DialogPanel>
        </>
      );
    return (
      <div className="w-full p-5 lg:p-8" aria-busy="true">
        <LoadingStatus
          visible={placeholderVisible}
          label={t("common:empty.loading")}
        >
          <Skeleton
            className="h-48 w-full"
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          />
        </LoadingStatus>
      </div>
    );
  }
  if (action.isError || !action.data) {
    if (isDialog)
      return (
        <>
          <DialogHeader>
            <DialogTitle>
              {t("pendingActions:dynamic.pendingAction")}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <p role="alert" className="text-sm text-destructive">
              {t("pendingActions:copy.85baf535b480")}
            </p>
          </DialogPanel>
        </>
      );
    return (
      <div className="w-full space-y-4 p-5 lg:p-8">
        <PageTitle title={t("pendingActions:copy.a93eb80c8601")} />
        <p role="alert" className="text-sm text-destructive">
          {t("pendingActions:copy.85baf535b480")}
        </p>
        <Link to={routes.pendingActions.path as never}>
          {t("pendingActions:copy.c4c695a8da8e")}
        </Link>
      </div>
    );
  }

  const email = currentTarget.data?.email ?? null;
  const isPending = action.data.state === "pending";
  const isDeactivationContract =
    action.data.action === "delete" &&
    action.data.targetType === "user" &&
    action.data.confirmation === "typed_name_step_up";
  const isBulkDeletion =
    action.data.action === "bulk_delete" &&
    action.data.targetType === "work_item" &&
    (action.data.confirmation === "typed_count" ||
      action.data.confirmation === "typed_count_step_up");
  const isImportChunkTarget = action.data.targetType === "import_chunk";
  const importChunkSummary = parseImportChunkSummary(action.data);
  const isImportChunk = importChunkSummary !== null;
  const importChunkRedacted = isImportChunkTarget && !isImportChunk;
  const importRunSummary = parseImportRunSummary(action.data);
  const isImportRun = importRunSummary !== null;
  const importRunRedacted =
    action.data.targetType === "import_run" && !isImportRun;
  const bulkSummary =
    isBulkDeletion &&
    action.data.summary?.redacted !== true &&
    typeof action.data.summary?.affectedCount === "number" &&
    Number.isInteger(action.data.summary.affectedCount) &&
    action.data.summary.affectedCount > 0 &&
    action.data.summary.affectedCount <= 500
      ? {
          count: action.data.summary.affectedCount,
          childrenAffected:
            typeof action.data.summary.childrenAffected === "number"
              ? action.data.summary.childrenAffected
              : 0,
          keys:
            typeof action.data.summary.selection === "object" &&
            action.data.summary.selection !== null &&
            !Array.isArray(action.data.summary.selection) &&
            Array.isArray(action.data.summary.selection.keys)
              ? action.data.summary.selection.keys.filter(
                  (key): key is string => typeof key === "string",
                )
              : [],
        }
      : null;
  const bulkRedacted =
    isBulkDeletion &&
    (!bulkSummary ||
      bulkSummary.keys.length !== bulkSummary.count ||
      new Set(bulkSummary.keys).size !== bulkSummary.count);
  const bulkTargets =
    !bulkRedacted && isBulkDeletion
      ? summaryRows(action.data.summary?.representativeTargets).filter(
          (row) => typeof row.key === "string" && typeof row.title === "string",
        )
      : [];
  const bulkProjects =
    !bulkRedacted && isBulkDeletion
      ? summaryRows(action.data.summary?.projects).filter(
          (row) =>
            typeof row.name === "string" && typeof row.count === "number",
        )
      : [];
  const bulkExcluded =
    !bulkRedacted && isBulkDeletion
      ? summaryRows(action.data.summary?.failed).filter(
          (row) => typeof row.id === "string" && typeof row.reason === "string",
        )
      : [];
  const storedResult =
    !bulkRedacted && isBulkDeletion && action.data.state === "executed"
      ? action.data.summary?.result
      : null;
  const bulkResult =
    storedResult &&
    typeof storedResult === "object" &&
    !Array.isArray(storedResult) &&
    Array.isArray(storedResult.succeeded) &&
    storedResult.succeeded.every((key) => typeof key === "string") &&
    Array.isArray(storedResult.failed)
      ? {
          succeeded: storedResult.succeeded as string[],
          failed: summaryRows(storedResult.failed).filter(
            (row) =>
              typeof row.id === "string" && typeof row.reason === "string",
          ),
        }
      : null;
  // MC-7: a >50-target MCP bulk assign lands here as an `mcp_destructive` click action.
  const isBulkAssign =
    action.data.action === "mcp_destructive" &&
    action.data.targetType === "work_item_bulk_assign" &&
    action.data.confirmation === "click";
  const bulkAssignSummary = (() => {
    const summary = action.data.summary;
    if (
      !isBulkAssign ||
      !summary ||
      summary.redacted === true ||
      summary.operation !== "assign" ||
      typeof summary.affectedCount !== "number" ||
      !Number.isInteger(summary.affectedCount) ||
      summary.affectedCount < 1 ||
      summary.affectedCount > 500 ||
      summary.selection === null ||
      typeof summary.selection !== "object" ||
      Array.isArray(summary.selection)
    )
      return null;
    const selection = summary.selection as Record<string, unknown>;
    if (selection.kind !== "keys" || !Array.isArray(selection.keys))
      return null;
    const keys = selection.keys.filter(
      (key): key is string => typeof key === "string",
    );
    const assignee =
      summary.assignee !== null &&
      typeof summary.assignee === "object" &&
      !Array.isArray(summary.assignee)
        ? (summary.assignee as Record<string, unknown>)
        : null;
    const hasAssigneeTarget = Boolean(
      assignee &&
        ((typeof assignee.personId === "string" &&
          assignee.personId.length > 0) ||
          (typeof assignee.id === "string" && assignee.id.length > 0)),
    );
    const assigneeName =
      assignee &&
      typeof assignee.name === "string" &&
      assignee.name.trim().length > 0
        ? assignee.name
        : null;
    return {
      count: summary.affectedCount,
      keys,
      assigneeName,
      assigneeRedacted: hasAssigneeTarget && assigneeName === null,
      targets: summaryRows(summary.representativeTargets).filter(
        (row) => typeof row.key === "string" && typeof row.title === "string",
      ),
      projects: summaryRows(summary.projects).filter(
        (row) => typeof row.name === "string" && typeof row.count === "number",
      ),
      failed: summaryRows(summary.failed).filter(
        (row) => typeof row.id === "string" && typeof row.reason === "string",
      ),
    };
  })();
  const bulkAssignRedacted =
    isBulkAssign &&
    (!bulkAssignSummary ||
      bulkAssignSummary.keys.length !== bulkAssignSummary.count ||
      new Set(bulkAssignSummary.keys).size !== bulkAssignSummary.count ||
      bulkAssignSummary.assigneeRedacted);
  const bulkAssignStoredResult =
    !bulkAssignRedacted && isBulkAssign && action.data.state === "executed"
      ? action.data.summary?.result
      : null;
  const bulkAssignResult =
    bulkAssignStoredResult &&
    typeof bulkAssignStoredResult === "object" &&
    !Array.isArray(bulkAssignStoredResult) &&
    Array.isArray(bulkAssignStoredResult.succeeded) &&
    bulkAssignStoredResult.succeeded.every((key) => typeof key === "string") &&
    Array.isArray(bulkAssignStoredResult.failed)
      ? {
          succeeded: bulkAssignStoredResult.succeeded as string[],
          failed: summaryRows(bulkAssignStoredResult.failed).filter(
            (row) =>
              typeof row.id === "string" && typeof row.reason === "string",
          ),
        }
      : null;
  const isWorkspaceAccess =
    action.data.action === "mcp_destructive" &&
    (action.data.targetType === "workspace_member_add" ||
      action.data.targetType === "workspace_invitation") &&
    action.data.confirmation === "click";
  const workspaceAccessSummary = (() => {
    const summary = action.data.summary;
    if (
      !isWorkspaceAccess ||
      !summary ||
      summary.redacted === true ||
      summary.kind !== action.data.targetType ||
      typeof summary.workspaceId !== "string" ||
      action.data.targetIds[0] !== summary.workspaceId ||
      action.data.targetWorkspaceId !== summary.workspaceId ||
      typeof summary.workspaceName !== "string" ||
      typeof summary.role !== "string"
    )
      return null;
    if (
      action.data.targetType === "workspace_member_add" &&
      typeof summary.userId === "string" &&
      action.data.targetIds[1] === summary.userId &&
      typeof summary.name === "string" &&
      typeof summary.email === "string"
    )
      return {
        kind: "workspace_member_add" as const,
        workspaceName: summary.workspaceName,
        userId: summary.userId,
        name: summary.name,
        email: summary.email,
        role: summary.role,
      };
    if (
      action.data.targetType === "workspace_invitation" &&
      typeof summary.email === "string" &&
      summary.email.length > 0 &&
      typeof summary.resend === "boolean"
    )
      return {
        kind: "workspace_invitation" as const,
        workspaceName: summary.workspaceName,
        email: summary.email,
        role: summary.role,
        resend: summary.resend,
      };
    return null;
  })();
  const workspaceAccessRedacted =
    isWorkspaceAccess && workspaceAccessSummary === null;
  const registeredName =
    registeredTarget &&
    action.data.summary?.redacted !== true &&
    typeof action.data.summary?.name === "string" &&
    action.data.summary.name.length > 0
      ? action.data.summary.name
      : null;
  const registeredProjectName =
    registeredName !== null &&
    typeof action.data.summary?.projectName === "string"
      ? action.data.summary.projectName
      : null;
  const registeredProjectImpact = (() => {
    const raw = action.data.summary?.impact;
    if (
      action.data.targetType !== "project" ||
      action.data.summary?.redacted === true ||
      raw === null ||
      typeof raw !== "object" ||
      Array.isArray(raw)
    )
      return null;
    const count = (key: string) => {
      const value = (raw as Record<string, unknown>)[key];
      return typeof value === "number" && Number.isInteger(value) && value >= 0
        ? value
        : null;
    };
    const workItems = count("workItems");
    const legacyTasks = count("legacyTasks");
    const members = count("members");
    const attachments = count("attachments");
    const workflowRules = count("workflowRules");
    const sourceLinks = count("sourceLinks");
    if (
      workItems === null ||
      legacyTasks === null ||
      members === null ||
      attachments === null ||
      workflowRules === null ||
      sourceLinks === null
    )
      return null;
    return {
      workItems,
      legacyTasks,
      members,
      attachments,
      workflowRules,
      sourceLinks,
    };
  })();
  const registeredRedacted = registeredTarget !== null && !registeredName;
  const isRegisteredTypedName =
    registeredTarget !== null &&
    (action.data.confirmation === "typed_name" ||
      action.data.confirmation === "typed_name_step_up");
  const isRegisteredClick =
    registeredTarget !== null && action.data.confirmation === "click";
  const isClickContract =
    isRegisteredClick ||
    (action.data.action === "delete" &&
      (action.data.targetType === "service_calendar" ||
        action.data.targetType === "saved_view" ||
        action.data.targetType === "relation" ||
        action.data.targetType === "comment" ||
        action.data.targetType === "attachment" ||
        action.data.targetType === "work_item") &&
      action.data.confirmation === "click");
  const relationSummary =
    action.data.targetType === "relation" &&
    typeof action.data.summary?.sourceKey === "string" &&
    typeof action.data.summary?.targetKey === "string" &&
    typeof action.data.summary?.relationType === "string"
      ? {
          sourceKey: action.data.summary.sourceKey,
          targetKey: action.data.summary.targetKey,
          type: action.data.summary.relationType,
          sourceTitle:
            typeof action.data.summary.sourceTitle === "string"
              ? action.data.summary.sourceTitle
              : "",
          targetTitle:
            typeof action.data.summary.targetTitle === "string"
              ? action.data.summary.targetTitle
              : "",
        }
      : null;
  const relationRedacted =
    action.data.targetType === "relation" &&
    action.data.summary?.redacted === true;
  const workItemSummary =
    action.data.targetType === "work_item" &&
    typeof action.data.summary?.key === "string" &&
    typeof action.data.summary?.title === "string"
      ? {
          key: action.data.summary.key,
          title: action.data.summary.title,
          childrenAffected:
            typeof action.data.summary.childrenAffected === "number"
              ? action.data.summary.childrenAffected
              : 0,
          projectName:
            typeof action.data.summary.projectName === "string"
              ? action.data.summary.projectName
              : "",
          requesterName:
            typeof action.data.summary.customerRequesterName === "string"
              ? action.data.summary.customerRequesterName
              : "",
          requestedByName:
            typeof action.data.summary.requestedByName === "string"
              ? action.data.summary.requestedByName
              : "",
          customerVisibility:
            action.data.summary.customerVisibility === "organisation" ||
            action.data.summary.customerVisibility === "private"
              ? action.data.summary.customerVisibility
              : "private",
          // `WI-21`: the item is retained for 30 days, then purged (restore ships in P2).
          recoveryDays:
            typeof action.data.summary.recoveryDays === "number"
              ? action.data.summary.recoveryDays
              : 30,
        }
      : null;
  const workItemRedacted =
    action.data.action === "delete" &&
    action.data.targetType === "work_item" &&
    (action.data.summary?.redacted === true || !workItemSummary);
  const parsedCommentSummary =
    action.data.targetType === "comment"
      ? parseCommentDeletionSummary(action.data.summary)
      : null;
  const commentSummary =
    parsedCommentSummary &&
    action.data.targetIds.length === 1 &&
    action.data.targetIds[0] === parsedCommentSummary.commentId
      ? parsedCommentSummary
      : null;
  const commentRedacted =
    action.data.targetType === "comment" && !commentSummary;
  const parsedAttachmentSummary =
    action.data.targetType === "attachment"
      ? parseAttachmentDeletionSummary(action.data.summary)
      : null;
  const attachmentSummary =
    parsedAttachmentSummary &&
    action.data.targetIds.length === 1 &&
    action.data.targetIds[0] === parsedAttachmentSummary.attachmentId
      ? parsedAttachmentSummary
      : null;
  const attachmentRedacted =
    action.data.targetType === "attachment" && !attachmentSummary;
  const canApprove =
    action.data.approvalSupported &&
    isPending &&
    !workItemRedacted &&
    !commentRedacted &&
    !attachmentRedacted &&
    !relationRedacted &&
    !bulkRedacted &&
    !bulkAssignRedacted &&
    !registeredRedacted &&
    !hardPurgeRedacted &&
    !importChunkRedacted &&
    !importRunRedacted &&
    !workspaceAccessRedacted &&
    ((isDeactivationContract && email !== null) ||
      isRegisteredTypedName ||
      isHardPurgeTypedName ||
      isClickContract ||
      isBulkDeletion ||
      isBulkAssign ||
      isImportChunk ||
      isImportRun ||
      isWorkspaceAccess);
  const availableMethods = factor.data?.availableMethods ?? [];
  const effectiveMethod = method;
  const factorUnavailable =
    factor.isLoading ||
    factor.isError ||
    !factor.data ||
    availableMethods.length === 0 ||
    !availableMethods.includes(effectiveMethod);

  async function approveAction() {
    if (commentRedacted || attachmentRedacted) return;
    if (registeredRedacted) return;
    if (hardPurgeRedacted) return;
    if (bulkAssignRedacted) return;
    if (workspaceAccessRedacted) return;
    if (isDeactivationContract && (!email || typedName !== email)) return;
    if (isRegisteredTypedName && typedName !== registeredName) return;
    if (isHardPurgeTypedName && typedName !== hardPurgeSummary?.label) return;
    if (
      isBulkDeletion &&
      (!bulkSummary || bulkRedacted || typedCount !== String(bulkSummary.count))
    )
      return;
    if (isImportChunk && typedCount !== String(importChunkSummary.recordCount))
      return;
    if (isImportRun && typedCount !== String(importRunSummary.totalCount))
      return;
    if (
      !isDeactivationContract &&
      !isRegisteredTypedName &&
      !isHardPurgeTypedName &&
      !isClickContract &&
      !isBulkDeletion &&
      !isBulkAssign &&
      !isImportChunk &&
      !isImportRun &&
      !isWorkspaceAccess
    )
      return;
    if (submittingRef.current || submitting || approvePendingForCurrent) return;
    if (needsStepUp && effectiveMethod === "email_otp") {
      if (!emailChallenge) return;
      if (isEmailChallengeExpired(emailChallenge)) {
        setEmailChallenge(null);
        setSecret("");
        setError(t("pendingActions:stepUp.proofRejected"));
        return;
      }
    }
    const capturedIntent = actionLifecycle.capture();
    const isCurrentIntent = () => actionLifecycle.isCurrent(capturedIntent);
    submittingRef.current = true;
    setError(null);
    setSubmitting(true);
    try {
      let payload: Parameters<typeof approveOwnPendingAction>[0];
      if (needsStepUp) {
        const stepUpToken = await createPendingActionProof({
          pendingActionId: id,
          method: effectiveMethod,
          secret,
          ...(activeEmailChallenge
            ? {
                emailChallenge: {
                  challengeId: activeEmailChallenge.challengeId,
                  nonce: activeEmailChallenge.nonce,
                },
              }
            : {}),
        });
        if (!isCurrentIntent()) return;
        payload = {
          id,
          ...(isDeactivationContract ||
          isRegisteredTypedName ||
          isHardPurgeTypedName
            ? { typedName }
            : { typedCount }),
          stepUpToken,
        };
      } else {
        payload = {
          id,
          ...(isDeactivationContract ||
          isRegisteredTypedName ||
          isHardPurgeTypedName
            ? { typedName }
            : isBulkDeletion || isImportChunk || isImportRun
              ? { typedCount }
              : {}),
        };
      }
      const requestId = ++nextApproveRequestId.current;
      pendingApprovalRequests.current.set(requestId, {
        payload,
        action: action.data,
      });
      const approved: unknown = await approve
        .mutateAsync({ id, requestId })
        .finally(() => {
          pendingApprovalRequests.current.delete(requestId);
        });
      const executed =
        (approved as ApprovedAction | null | undefined)?.state === "executed";
      if (
        executed &&
        action.data?.targetType === "api_key" &&
        action.data.targetWorkspaceId
      )
        void queryClient.invalidateQueries({
          queryKey: ["service-keys", action.data.targetWorkspaceId],
        });
      // A deleted workspace or project must not stay the shell's active context. Leave
      // before the cache refetches below, so nothing re-reads the deleted record (404).
      if (isCurrentIntent()) {
        if (executed && action.data?.targetType === "workspace") {
          await navigate({ to: "/dashboard" });
        } else if (executed && action.data?.targetType === "project") {
          if (activeWorkspace?.id) await navigate({ to: "/agent" });
          else await navigate({ to: "/dashboard" });
        }
        // The role's page no longer exists: return to the roles list.
        if (executed && action.data?.targetType === "workspace_role") {
          await navigate({ to: "/dashboard/settings/workspace/roles" });
        }
        if (
          executed &&
          action.data?.targetType === "team" &&
          action.data.targetIds.some(
            (targetId) =>
              location.pathname ===
              routes.workspaceTeamDetail.build({ id: targetId }),
          )
        ) {
          await navigate({ href: routes.workspaceTeams.build() });
        }
        // The deleted calendar's editor would refetch into its 404: return to the list.
        if (
          executed &&
          action.data?.targetType === "service_calendar" &&
          action.data.targetIds.some(
            (targetId) =>
              location.pathname ===
              routes.serviceCalendarEditor.build({ id: targetId }),
          )
        ) {
          await navigate({ href: routes.serviceCalendars.build() });
        }
      }
      if (executed && action.data?.targetType === "team") {
        for (const targetId of action.data.targetIds)
          queryClient.removeQueries({ queryKey: ["team", targetId] });
      }
      const targetPrefixes = executed
        ? (PENDING_ACTION_TARGET_QUERY_PREFIXES[
            action.data?.targetType ?? ""
          ] ?? [])
        : [];
      const workItemDeleted =
        executed && action.data?.targetType === "work_item";
      if (workItemDeleted && isCurrentIntent())
        await leaveDeletedWorkItems(action.data?.targetIds);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["me", "pending-actions"] }),
        queryClient.invalidateQueries({
          queryKey: ["me", "pending-action", id],
        }),
        queryClient.invalidateQueries({
          queryKey: ["work-items", "relations"],
        }),
        queryClient.invalidateQueries({ queryKey: ["work-items", "activity"] }),
        queryClient.invalidateQueries({ queryKey: ["task-relations"] }),
        queryClient.invalidateQueries({ queryKey: ["activities"] }),
        queryClient.invalidateQueries({
          queryKey: ["work-items", "attachments"],
        }),
        ...(workItemDeleted
          ? [
              queryClient.invalidateQueries({ queryKey: ["work-items"] }),
              queryClient.invalidateQueries({ queryKey: ["tasks"] }),
            ]
          : []),
        queryClient.invalidateQueries({
          queryKey: instanceUsersKey,
          refetchType: "all",
        }),
        ...(registeredTarget
          ? REGISTERED_DELETION_QUERY_KEYS.map((key) =>
              queryClient.invalidateQueries({
                queryKey: [key],
                refetchType: "all",
              }),
            )
          : []),
        ...targetPrefixes.map((key) =>
          queryClient.invalidateQueries({ queryKey: [key] }),
        ),
        ...(executed && action.data?.targetType === "identity_connection"
          ? [
              queryClient.invalidateQueries({
                queryKey: ["god-mode", "identity-connections"],
                refetchType: "all",
              }),
            ]
          : []),
        ...(isOrganisationHardPurge
          ? [
              queryClient.invalidateQueries({
                queryKey: ["god-mode", "organisations"],
                refetchType: "all",
              }),
            ]
          : []),
      ]);
      if (!isCurrentIntent()) return;
      if (needsStepUp) setSecret("");
      if (isRegisteredTypedName || isHardPurgeTypedName) setTypedName("");
      if (isDeactivationContract) {
        setSecret("");
        setNotice(t("pendingActions:dynamic.deactivationApproved"));
      }
      if (executed) onExecuted?.();
    } catch (cause) {
      if (!isCurrentIntent()) return;
      if (
        cause instanceof HttpError &&
        cause.status === 429 &&
        effectiveMethod === "email_otp"
      ) {
        setResendCooldown(
          retryAfterFromError(cause) ?? DEFAULT_RATE_LIMIT_SECONDS,
        );
      }
      setError(
        roleRefusalOf(cause)
          ? roleRefusalText(t, ...(roleRefusalOf(cause) as [string, Body]))
          : t(
              approvalErrorKey(
                cause,
                isRegisteredTypedName || isHardPurgeTypedName,
              ),
              {
                seconds:
                  retryAfterFromError(cause) ?? DEFAULT_RATE_LIMIT_SECONDS,
              },
            ),
      );
      setSecret("");
      setEmailChallenge(null);
    } finally {
      if (isCurrentIntent()) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }

  /**
   * An executed work-item (or bulk) deletion: leave the deleted task's page for the project
   * board (as Kaneo's delete did) and drop its cached task detail, so nothing re-reads or
   * shows the deleted record.
   */
  async function leaveDeletedWorkItems(targetIds: string[] | undefined) {
    const keys = new Set(targetIds ?? []);
    const onPage = TASK_PAGE_PATH.exec(location.pathname);
    if (onPage) {
      const [, workspaceId, projectId, taskId] = onPage;
      const current = queryClient.getQueryData<Pick<Task, "number">>([
        "task",
        taskId,
      ]);
      const cachedProject = queryClient.getQueryData<{ slug?: string }>([
        "projects",
        workspaceId,
        projectId,
      ]);
      const slug = cachedProject?.slug ?? "";
      const deletedHere =
        current?.number != null &&
        !!slug &&
        keys.has(`${slug}-${current.number}`);
      if (deletedHere) {
        await navigate({
          to: "/dashboard/workspace/$workspaceId/project/$projectId/board",
          params: { workspaceId, projectId },
          replace: true,
        });
        queryClient.removeQueries({ queryKey: ["task", taskId] });
      }
    }
    // The canonical page of a deleted item would refetch into its 404 state: return to the
    // project board first, then drop its cached detail.
    const canonicalKey = CANONICAL_PAGE_PATH.exec(location.pathname)?.[1];
    const openKey = canonicalKey ? decodeURIComponent(canonicalKey) : undefined;
    if (openKey && keys.has(openKey)) {
      const projectKey = openKey.slice(0, openKey.lastIndexOf("-"));
      if (projectKey)
        await navigate({
          href: routes.workItemList.build({ projectKey }, { layout: "board" }),
          replace: true,
        });
      queryClient.removeQueries({
        queryKey: ["work-items", "detail", openKey],
      });
    }
  }

  async function cancelAction() {
    if (
      cancel.isPending ||
      submittingRef.current ||
      submitting ||
      approvePendingForCurrent
    )
      return;
    const capturedIntent = actionLifecycle.capture();
    const isCurrentIntent = () => actionLifecycle.isCurrent(capturedIntent);
    setError(null);
    try {
      await cancel.mutateAsync(id);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["me", "pending-actions"] }),
        queryClient.invalidateQueries({
          queryKey: ["me", "pending-action", id],
        }),
      ]);
      if (!isCurrentIntent()) return;
      setNotice(t("pendingActions:dynamic.cancelled"));
      onCancelled?.();
    } catch {
      if (!isCurrentIntent()) return;
      setError(t("pendingActions:dynamic.cancelFailed"));
    }
  }

  const approving = submitting || approvePendingForCurrent;
  const deleting =
    approving &&
    action.data.targetType !== "relation" &&
    action.data.targetType !== "user" &&
    (action.data.action === "delete" || isBulkDeletion || isHardPurgeTypedName);
  const actionButtons = (
    <div className="flex flex-wrap gap-2">
      <Button
        aria-busy={approving || undefined}
        className={approving ? "gap-1 px-1" : undefined}
        disabled={
          submitting ||
          approvePendingForCurrent ||
          (isDeactivationContract && typedName !== email) ||
          (isRegisteredTypedName && typedName !== registeredName) ||
          (isHardPurgeTypedName && typedName !== hardPurgeSummary?.label) ||
          (isBulkDeletion && typedCount !== String(bulkSummary?.count)) ||
          (isImportChunk &&
            typedCount !== String(importChunkSummary.recordCount)) ||
          (isImportRun && typedCount !== String(importRunSummary.totalCount)) ||
          (needsStepUp &&
            (factorUnavailable ||
              (effectiveMethod === "email_otp" &&
                (sendingEmailCode || !activeEmailChallenge)) ||
              (effectiveMethod !== "sso_prompt_login" && secret.length === 0)))
        }
        onClick={() => void approveAction()}
        variant={
          isClickContract ||
          isBulkDeletion ||
          isImportChunk ||
          isImportRun ||
          isRegisteredTypedName ||
          isHardPurgeTypedName
            ? "destructive"
            : "default"
        }
      >
        {approving ? (
          <Spinner
            aria-hidden="true"
            className="size-3.5"
            data-slot="button-loading-indicator"
          />
        ) : null}
        {isClickContract ||
        isBulkDeletion ||
        isImportChunk ||
        isImportRun ||
        isRegisteredTypedName ||
        isHardPurgeTypedName
          ? isImportRun
            ? t("pendingActions:importRun.approve")
            : isImportChunk
              ? t(
                  importChunkSummary.operation === "records"
                    ? "pendingActions:importChunk.approveRecords"
                    : "pendingActions:importChunk.approveLinks",
                )
              : t(
                  action.data.targetType === "relation"
                    ? "tasksExtra:relations.removeRelation"
                    : "common:actions.delete",
                )
          : isWorkspaceAccess
            ? t(
                workspaceAccessSummary?.kind === "workspace_member_add"
                  ? "pendingActions:workspaceAccess.approveAdd"
                  : "pendingActions:workspaceAccess.approveInvitation",
              )
            : isBulkAssign
              ? t("pendingActions:bulkAssign.approve")
              : t("pendingActions:copy.a2b52d875e8b")}
      </Button>
      <Button
        variant="outline"
        disabled={cancel.isPending || approving}
        onClick={() => void cancelAction()}
      >
        {t("pendingActions:copy.84837a216817")}
      </Button>
    </div>
  );

  const actionLabel =
    isHardPurge && hardPurgeSummary
      ? t(
          hardPurgeSummary.targetType === "organisation"
            ? "pendingActions:hardPurge.organisationAction"
            : hardPurgeSummary.targetType === "project"
              ? "pendingActions:hardPurge.projectAction"
              : "pendingActions:hardPurge.workItemAction",
          {
            defaultValue:
              hardPurgeSummary.targetType === "organisation"
                ? "Permanently purge organisation"
                : hardPurgeSummary.targetType === "project"
                  ? "Permanently purge project"
                  : "Permanently purge request",
          },
        )
      : isHardPurge
        ? t("pendingActions:hardPurge.unavailableTitle", {
            defaultValue: "Purge summary unavailable",
          })
        : action.data.action === "delete" && action.data.targetType === "user"
          ? t("pendingActions:dynamic.deactivatePerson", { email: "" })
          : action.data.targetType === "attachment"
            ? t("pendingActions:attachment.action")
            : action.data.targetType === "comment"
              ? t("pendingActions:comment.action")
              : action.data.targetType === "relation"
                ? t("tasksExtra:relations.removeRelation")
                : isBulkDeletion
                  ? t("pendingActions:bulk.action")
                  : action.data.targetType === "import_run"
                    ? t(
                        importRunSummary
                          ? "pendingActions:importRun.action"
                          : "pendingActions:importRun.unavailable",
                      )
                    : isImportChunkTarget
                      ? t(
                          importChunkSummary
                            ? importChunkSummary.operation === "records"
                              ? "pendingActions:importChunk.actionRecords"
                              : "pendingActions:importChunk.actionLinks"
                            : "pendingActions:importChunk.unavailable",
                        )
                      : registeredTarget
                        ? t(
                            `pendingActions:registered.actions.${registeredTarget}`,
                          )
                        : t(pendingActionLabelKey(action.data));
  // In place, the approval is the one confirmation: it is titled with the destructive
  // action (for example "Delete project"), not a generic "pending action".
  const heading =
    action.data.action === "delete" && action.data.targetType === "user"
      ? t("pendingActions:dynamic.approveDeactivation")
      : isDialog &&
          (isClickContract ||
            isBulkDeletion ||
            isBulkAssign ||
            isWorkspaceAccess ||
            isImportChunk ||
            isImportRun ||
            isRegisteredTypedName ||
            isHardPurgeTypedName)
        ? actionLabel
        : t("pendingActions:dynamic.pendingAction");
  const requestedFrom = `${t("pendingActions:dynamic.requestedFrom", {
    origin: t(`pendingActions:dynamic.origins.${action.data.origin}`),
  })} ${new Date(action.data.expiresAt).toLocaleString(i18n.language)}.`;
  const content = (
    <>
      <dl className="grid gap-2 text-sm sm:grid-cols-[8rem_1fr]">
        <dt className="text-muted-foreground">
          {t("pendingActions:copy.97c89a4d6630")}
        </dt>
        <dd>{actionLabel} </dd>
        <dt className="text-muted-foreground">
          {t("pendingActions:copy.61ad50a9b918")}
        </dt>
        <dd>
          {importRunSummary ? (
            <div className="space-y-2">
              <p>
                {t("pendingActions:importRun.count", {
                  count: importRunSummary.totalCount,
                })}
              </p>
              <p>
                {t("pendingActions:importRun.writes", {
                  count: importRunSummary.writes,
                })}
              </p>
              <p className="text-muted-foreground">
                {t("pendingActions:importRun.source", {
                  plugin: importRunSummary.pluginId,
                  version: importRunSummary.mappingVersion,
                })}
              </p>
              <Link
                to={routes.godModeImportRun.path}
                params={{ id: importRunSummary.runId }}
                className="underline underline-offset-4"
              >
                {t("pendingActions:importRun.open")}
              </Link>
            </div>
          ) : importRunRedacted ? (
            t("pendingActions:importRun.hidden")
          ) : importChunkSummary ? (
            <p>
              {t(
                importChunkSummary.operation === "records"
                  ? "pendingActions:importChunk.countRecords"
                  : "pendingActions:importChunk.countLinks",
                { count: importChunkSummary.recordCount },
              )}
            </p>
          ) : importChunkRedacted ? (
            t("pendingActions:importChunk.hidden")
          ) : bulkSummary && !bulkRedacted ? (
            <div className="space-y-2">
              <p>
                {t("pendingActions:bulk.count", {
                  count: bulkSummary.count,
                })}
              </p>
              <ul
                className="max-h-64 overflow-y-auto"
                aria-label={t("pendingActions:bulk.targets")}
              >
                {bulkSummary.keys.map((key) => {
                  const target = bulkTargets.find((row) => row.key === key);
                  return (
                    <li key={key}>
                      {key}
                      {target ? ` · ${target.title}` : ""}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : bulkRedacted ? (
            t("workItemsExtra:deletion.hidden")
          ) : bulkAssignSummary && !bulkAssignRedacted ? (
            <div className="space-y-2">
              <p>
                {t("pendingActions:bulkAssign.count", {
                  count: bulkAssignSummary.count,
                })}
                {bulkAssignSummary.assigneeName
                  ? ` ${t("pendingActions:bulkAssign.assignee", { name: bulkAssignSummary.assigneeName })}`
                  : ""}
              </p>
              <ul
                className="max-h-64 overflow-y-auto"
                aria-label={t("pendingActions:bulkAssign.targets")}
              >
                {bulkAssignSummary.keys.map((key) => {
                  const target = bulkAssignSummary.targets.find(
                    (row) => row.key === key,
                  );
                  return (
                    <li key={key}>
                      {key}
                      {target ? ` · ${target.title}` : ""}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : bulkAssignRedacted ? (
            t("pendingActions:bulkAssign.hidden")
          ) : workspaceAccessSummary ? (
            <p>
              {workspaceAccessSummary.kind === "workspace_member_add"
                ? t("pendingActions:workspaceAccess.addSummary", {
                    name: workspaceAccessSummary.name,
                    email: workspaceAccessSummary.email,
                    role: workspaceAccessSummary.role,
                    workspace: workspaceAccessSummary.workspaceName,
                  })
                : t(
                    workspaceAccessSummary.resend
                      ? "pendingActions:workspaceAccess.resendSummary"
                      : "pendingActions:workspaceAccess.invitationSummary",
                    {
                      email: workspaceAccessSummary.email,
                      role: workspaceAccessSummary.role,
                      workspace: workspaceAccessSummary.workspaceName,
                      resend: workspaceAccessSummary.resend,
                    },
                  )}
            </p>
          ) : workspaceAccessRedacted ? (
            t("pendingActions:workspaceAccess.hidden")
          ) : attachmentSummary ? (
            <span>
              {attachmentSummary.key} · {attachmentSummary.title}
            </span>
          ) : attachmentRedacted ? (
            t("pendingActions:attachment.hidden")
          ) : commentSummary ? (
            <span>
              {commentSummary.key} · {commentSummary.title}
            </span>
          ) : commentRedacted ? (
            t("pendingActions:comment.hidden")
          ) : workItemSummary ? (
            <span>
              {workItemSummary.key} · {workItemSummary.title}
              {workItemSummary.projectName ? (
                <span className="block text-muted-foreground">
                  {t("workItemsExtra:deletion.project", {
                    project: workItemSummary.projectName,
                  })}
                </span>
              ) : null}
            </span>
          ) : workItemRedacted ? (
            t("workItemsExtra:deletion.hidden")
          ) : relationSummary ? (
            <span>
              {relationSummary.sourceKey} · {relationSummary.sourceTitle}
              {" — "}
              {t(`workItemsExtra:relations.types.${relationSummary.type}`)}
              {" — "}
              {relationSummary.targetKey} · {relationSummary.targetTitle}
            </span>
          ) : relationRedacted ? (
            t("workItemsExtra:relations.hidden", { count: 1 })
          ) : hardPurgeSummary ? (
            <span>{hardPurgeSummary.label}</span>
          ) : hardPurgeRedacted ? (
            t("pendingActions:registered.hidden")
          ) : registeredName ? (
            <span>
              {registeredName}
              {registeredProjectName ? ` · ${registeredProjectName}` : ""}
            </span>
          ) : registeredRedacted ? (
            t("pendingActions:registered.hidden")
          ) : (
            (email ?? action.data.targetIds.join(", "))
          )}
        </dd>
        <dt className="text-muted-foreground">
          {t("pendingActions:copy.bae7d5be7082")}
        </dt>
        <dd>{t(`pendingActions:dynamic.states.${action.data.state}`)}</dd>
        {action.data.invalidationReason && (
          <>
            <dt className="text-muted-foreground">
              {t("pendingActions:copy.f219cc0614ae")}
            </dt>
            <dd>
              {t(
                `pendingActions:dynamic.reasons.${action.data.invalidationReason}`,
              )}
            </dd>
          </>
        )}
      </dl>
      {attachmentSummary && (
        <section
          className="space-y-2 text-sm"
          aria-label={t("pendingActions:attachment.preview")}
        >
          <p className="break-words font-medium">
            {attachmentSummary.filename}
          </p>
          <p>
            {attachmentSummary.mimeType} ·{" "}
            {t("pendingActions:attachment.bytes", {
              count: attachmentSummary.size,
            })}
          </p>
          <p className="text-muted-foreground">
            {attachmentSummary.alreadyDeleted
              ? t("pendingActions:attachment.alreadyDeleted")
              : t("pendingActions:attachment.confirmation", {
                  hours: attachmentSummary.recoveryHours,
                })}
          </p>
          {!isDialog && (
            <Link
              to={routes.workItemDetail.path}
              params={{ key: attachmentSummary.key }}
              search={{
                sections: {
                  itemKey: attachmentSummary.key,
                  open: ["attachments"],
                },
              }}
              className="underline underline-offset-4"
            >
              {t("pendingActions:attachment.open")}
            </Link>
          )}
        </section>
      )}
      {commentSummary && (
        <section
          className="space-y-2 text-sm"
          aria-label={t("pendingActions:comment.preview")}
        >
          <p className="font-medium">
            {t(`pendingActions:comment.${commentSummary.visibility}`)}
          </p>
          <p className="whitespace-pre-wrap break-words">
            {commentSummary.alreadyDeleted
              ? t("pendingActions:comment.alreadyDeleted")
              : commentSummary.preview || t("pendingActions:comment.empty")}
          </p>
          {!isDialog && (
            <Link
              to={routes.workItemDetail.path}
              params={{ key: commentSummary.key }}
              search={{ comment: commentSummary.commentId }}
              className="underline underline-offset-4"
            >
              {t("pendingActions:comment.open")}
            </Link>
          )}
          <p className="text-muted-foreground">
            {t("pendingActions:comment.confirmation")}
          </p>
        </section>
      )}
      {bulkSummary && !bulkRedacted && (
        <div className="space-y-2 text-sm text-muted-foreground">
          {bulkProjects.length > 0 && (
            <ul>
              {bulkProjects.map((project) => (
                <li key={String(project.id ?? project.name)}>
                  {String(project.name)} · {String(project.count)}
                </li>
              ))}
            </ul>
          )}
          <p>{t("pendingActions:bulk.recovery")}</p>
          {bulkSummary.childrenAffected > 0 && (
            <p>
              {t("workItemsExtra:deletion.childrenAffected", {
                count: bulkSummary.childrenAffected,
              })}
            </p>
          )}
        </div>
      )}
      {bulkAssignSummary && !bulkAssignRedacted && (
        <div className="space-y-2 text-sm text-muted-foreground">
          {bulkAssignSummary.projects.length > 0 && (
            <ul>
              {bulkAssignSummary.projects.map((project) => (
                <li key={String(project.id ?? project.name)}>
                  {String(project.name)} · {String(project.count)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {bulkExcluded.length > 0 && (
        <section
          className="space-y-2 text-sm"
          aria-label={t("pendingActions:bulk.excluded")}
        >
          <h2 className="font-medium">{t("pendingActions:bulk.excluded")}</h2>
          <ul>
            {bulkExcluded.map((entry) => (
              <li key={String(entry.id)}>
                {String(entry.id)} · {String(entry.reason)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {bulkAssignSummary && bulkAssignSummary.failed.length > 0 && (
        <section
          className="space-y-2 text-sm"
          aria-label={t("pendingActions:bulkAssign.excluded", {
            count: bulkAssignSummary.failed.length,
          })}
        >
          <h2 className="font-medium">
            {t("pendingActions:bulkAssign.excluded", {
              count: bulkAssignSummary.failed.length,
            })}
          </h2>
          <ul>
            {bulkAssignSummary.failed.map((entry) => (
              <li key={String(entry.id)}>
                {String(entry.id)} · {String(entry.reason)}
              </li>
            ))}
          </ul>
        </section>
      )}
      {bulkAssignResult && (
        <section
          className="space-y-2 text-sm"
          role="status"
          aria-label={t("pendingActions:bulkAssign.result", {
            succeeded: bulkAssignResult.succeeded.length,
            failed: bulkAssignResult.failed.length,
          })}
        >
          <h2 className="font-medium">
            {t("pendingActions:bulkAssign.result", {
              succeeded: bulkAssignResult.succeeded.length,
              failed: bulkAssignResult.failed.length,
            })}
          </h2>
          <p>
            {t("pendingActions:bulkAssign.succeeded", {
              count: bulkAssignResult.succeeded.length,
            })}
          </p>
          <ul>
            {bulkAssignResult.succeeded.map((key) => (
              <li key={key}>{key}</li>
            ))}
          </ul>
          {bulkAssignResult.failed.length > 0 && (
            <ul>
              {bulkAssignResult.failed.map((entry) => (
                <li key={String(entry.id)}>
                  {String(entry.id)} · {String(entry.reason)}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {bulkResult && (
        <section
          className="space-y-2 text-sm"
          role="status"
          aria-label={t("pendingActions:bulk.result", {
            succeeded: bulkResult.succeeded.length,
            failed: bulkResult.failed.length,
          })}
        >
          <h2 className="font-medium">
            {t("pendingActions:bulk.result", {
              succeeded: bulkResult.succeeded.length,
              failed: bulkResult.failed.length,
            })}
          </h2>
          <p>
            {t("pendingActions:bulk.succeeded", {
              count: bulkResult.succeeded.length,
            })}
          </p>
          <ul>
            {bulkResult.succeeded.map((key) => (
              <li key={key}>{key}</li>
            ))}
          </ul>
          {bulkResult.failed.length > 0 && (
            <ul>
              {bulkResult.failed.map((entry) => (
                <li key={String(entry.id)}>
                  {String(entry.id)} · {String(entry.reason)}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {workItemSummary && workItemSummary.childrenAffected > 0 && (
        <p className="text-sm text-muted-foreground">
          {t("workItemsExtra:deletion.childrenAffected", {
            count: workItemSummary.childrenAffected,
          })}
        </p>
      )}
      {workItemSummary && (
        // `WI-23`: identify the customer requester, deleting actor, portal effect and retention.
        <section
          className="space-y-1 text-muted-foreground text-sm"
          aria-label={t("workItemsExtra:deletion.impact")}
        >
          {workItemSummary.requesterName ? (
            <p>
              {t("workItemsExtra:deletion.customerRequester", {
                name: workItemSummary.requesterName,
              })}
            </p>
          ) : null}
          {workItemSummary.requestedByName ? (
            <p>
              {t("workItemsExtra:deletion.requestedBy", {
                name: workItemSummary.requestedByName,
              })}
            </p>
          ) : null}
          <p>
            {t("workItemsExtra:deletion.portalVisibility", {
              visibility: t(
                `workItemsExtra:deletion.visibility.${workItemSummary.customerVisibility}`,
              ),
            })}
          </p>
          <p>
            {t(
              `workItemsExtra:deletion.portalRemoval.${workItemSummary.customerVisibility}`,
            )}
          </p>
          <p>
            {t("workItemsExtra:deletion.retention", {
              days: workItemSummary.recoveryDays,
            })}
          </p>
        </section>
      )}
      {registeredTarget === "project" && registeredProjectImpact && (
        <section
          className="space-y-1 text-muted-foreground text-sm"
          aria-label={t("pendingActions:registered.projectImpact")}
        >
          <p>
            {t("pendingActions:registered.projectWorkItems", {
              count: registeredProjectImpact.workItems,
            })}
          </p>
          <p>
            {t("pendingActions:registered.projectLegacyTasks", {
              count: registeredProjectImpact.legacyTasks,
            })}
          </p>
          <p>
            {t("pendingActions:registered.projectMembers", {
              count: registeredProjectImpact.members,
            })}
          </p>
          <p>
            {t("pendingActions:registered.projectAttachments", {
              count: registeredProjectImpact.attachments,
            })}
          </p>
          <p>
            {t("pendingActions:registered.projectWorkflowRules", {
              count: registeredProjectImpact.workflowRules,
            })}
          </p>
          <p>
            {t("pendingActions:registered.projectSourceLinks", {
              count: registeredProjectImpact.sourceLinks,
            })}
          </p>
          <p>
            {t("pendingActions:registered.projectRecovery", {
              days:
                typeof action.data.summary?.recoveryDays === "number"
                  ? action.data.summary.recoveryDays
                  : 30,
            })}
          </p>
        </section>
      )}
      {isHardPurge &&
        (hardPurgeSummary ? (
          <section
            className="space-y-3 text-sm"
            aria-label={t("pendingActions:hardPurge.impactTitle", {
              defaultValue: "Purge impact",
            })}
          >
            <Alert variant="warning">
              <AlertTitle>
                {t("pendingActions:hardPurge.impactTitle", {
                  defaultValue: "Purge impact",
                })}
              </AlertTitle>
              <AlertDescription>
                {t(
                  isOrganisationHardPurge
                    ? "pendingActions:hardPurge.irreversibleImpact"
                    : "pendingActions:hardPurge.irreversibleTargetImpact",
                  {
                    defaultValue: isOrganisationHardPurge
                      ? "This permanently removes the organisation and its customer data. Audit history is retained, and unrelated projects in shared workspaces are preserved."
                      : "This permanently removes the selected soft-deleted target and its retained data. Audit history is retained.",
                  },
                )}
              </AlertDescription>
            </Alert>
            <ul className="space-y-1 text-muted-foreground">
              <li>
                {t("pendingActions:hardPurge.workItemsCount", {
                  count: hardPurgeSummary.workItems,
                  defaultValue: `Requests and work items: ${hardPurgeSummary.workItems}`,
                })}
              </li>
              <li>
                {t("pendingActions:hardPurge.commentsCount", {
                  count: hardPurgeSummary.comments,
                  defaultValue: `Comments: ${hardPurgeSummary.comments}`,
                })}
              </li>
              <li>
                {t("pendingActions:hardPurge.attachmentsCount", {
                  count: hardPurgeSummary.attachments,
                  defaultValue: `Attachments: ${hardPurgeSummary.attachments}`,
                })}
              </li>
              {hardPurgeSummary.organisationImpact ? (
                <>
                  <li>
                    {t("pendingActions:hardPurge.organisationsCount", {
                      count: hardPurgeSummary.organisationImpact.organisations,
                      defaultValue: `Organisations: ${hardPurgeSummary.organisationImpact.organisations}`,
                    })}
                  </li>
                  <li>
                    {t("pendingActions:hardPurge.projectsCount", {
                      count: hardPurgeSummary.organisationImpact.projects,
                      defaultValue: `Projects: ${hardPurgeSummary.organisationImpact.projects}`,
                    })}
                  </li>
                  <li>
                    {t("pendingActions:hardPurge.peopleCount", {
                      count: hardPurgeSummary.organisationImpact.people,
                      defaultValue: `People: ${hardPurgeSummary.organisationImpact.people}`,
                    })}
                  </li>
                  <li>
                    {t("pendingActions:hardPurge.submissionsCount", {
                      count: hardPurgeSummary.organisationImpact.submissions,
                      defaultValue: `Portal submissions: ${hardPurgeSummary.organisationImpact.submissions}`,
                    })}
                  </li>
                  <li>
                    {t("pendingActions:hardPurge.storageObjectsCount", {
                      count:
                        hardPurgeSummary.organisationImpact
                          .storageObjectsQueued,
                      defaultValue: `Storage objects queued for cleanup: ${hardPurgeSummary.organisationImpact.storageObjectsQueued}`,
                    })}
                  </li>
                </>
              ) : null}
            </ul>
            <p>
              {t("pendingActions:hardPurge.noLegalHold", {
                defaultValue: "Legal hold check: none found.",
              })}
            </p>
            <p>
              {t("pendingActions:hardPurge.retention", {
                defaultValue:
                  "Retention check: this target is already soft-deleted.",
              })}
            </p>
          </section>
        ) : (
          <Alert variant="error">
            <AlertTitle>
              {t("pendingActions:hardPurge.unavailableTitle", {
                defaultValue: "Purge summary unavailable",
              })}
            </AlertTitle>
            <AlertDescription>
              {t("pendingActions:hardPurge.unavailableDescription", {
                defaultValue:
                  "Reload this pending action before approving. The target and eligibility details could not be verified.",
              })}
            </AlertDescription>
          </Alert>
        ))}
      {action.data.action === "delete" && action.data.targetType === "user" && (
        <p className="text-sm text-muted-foreground">
          {t("pendingActions:copy.71f269fe7eee")}
        </p>
      )}
      <p
        role="status"
        aria-atomic="true"
        className={deleting || notice ? "text-sm" : "sr-only"}
      >
        {deleting ? t("common:actions.deleting") : notice}
      </p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {action.data.action === "delete" &&
        action.data.targetType === "user" &&
        !isPending &&
        !isDialog && (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              {t("pendingActions:requestFreshDeactivation")}
            </p>
            <Button
              variant="outline"
              render={<Link to={routes.godModeUsers.path as never} />}
            >
              {t("pendingActions:openUsers")}
            </Button>
          </div>
        )}
      {canApprove && (
        <div className={isDialog ? "space-y-4" : "space-y-4 border-t pt-4"}>
          {isDeactivationContract && (
            <div className="space-y-2">
              <Label htmlFor="confirm-current-email">
                {t("pendingActions:copy.c65f42061785")}
              </Label>
              <Input
                id="confirm-current-email"
                autoComplete="off"
                value={typedName}
                onChange={(event) => setTypedName(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">{email}</p>
            </div>
          )}
          {(isRegisteredTypedName && registeredName) ||
          (isHardPurgeTypedName && hardPurgeSummary) ? (
            <div className="space-y-2">
              <Label htmlFor="confirm-target-name">
                {t(
                  isHardPurgeTypedName
                    ? "pendingActions:hardPurge.confirmTarget"
                    : registeredTarget === "project"
                      ? "pendingActions:registered.confirmProjectKey"
                      : "pendingActions:registered.confirmName",
                  {
                    defaultValue: isHardPurgeTypedName
                      ? "Type the exact target label"
                      : "Type the exact name",
                  },
                )}
              </Label>
              <Input
                id="confirm-target-name"
                autoComplete="off"
                value={typedName}
                onChange={(event) => setTypedName(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                {hardPurgeSummary?.label ?? registeredName}
              </p>
            </div>
          ) : null}
          {isBulkDeletion && bulkSummary && (
            <div className="space-y-2">
              <Label htmlFor="confirm-item-count">
                {t("pendingActions:bulk.confirmCount", {
                  count: bulkSummary.count,
                })}
              </Label>
              <Input
                id="confirm-item-count"
                inputMode="numeric"
                autoComplete="off"
                value={typedCount}
                onChange={(event) => setTypedCount(event.target.value)}
              />
            </div>
          )}
          {isImportChunk && importChunkSummary && (
            <div className="space-y-2">
              <Label htmlFor="confirm-import-chunk-count">
                {t(
                  importChunkSummary.operation === "records"
                    ? "pendingActions:importChunk.confirmRecords"
                    : "pendingActions:importChunk.confirmLinks",
                  { count: importChunkSummary.recordCount },
                )}
              </Label>
              <Input
                id="confirm-import-chunk-count"
                inputMode="numeric"
                autoComplete="off"
                value={typedCount}
                onChange={(event) => setTypedCount(event.currentTarget.value)}
              />
            </div>
          )}
          {isImportRun && importRunSummary && (
            <div className="space-y-2">
              <Label htmlFor="confirm-import-run-count">
                {t("pendingActions:importRun.confirm", {
                  count: importRunSummary.totalCount,
                })}
              </Label>
              <Input
                id="confirm-import-run-count"
                inputMode="numeric"
                autoComplete="off"
                value={typedCount}
                onChange={(event) => setTypedCount(event.currentTarget.value)}
              />
            </div>
          )}
          {needsStepUp && (
            <>
              {availableMethods.length > 1 && (
                <div className="space-y-2">
                  <Label htmlFor="pending-action-step-up-method">
                    {t("pendingActions:copy.3a725803c822")}
                  </Label>
                  <Select
                    disabled={
                      sendingEmailCode || submitting || approvePendingForCurrent
                    }
                    value={method}
                    onValueChange={(value) => {
                      if (availableMethods.includes(value as StepUpMethod)) {
                        setMethod(value as StepUpMethod);
                        setSecret("");
                        setEmailChallenge(null);
                      }
                    }}
                  >
                    <SelectTrigger id="pending-action-step-up-method">
                      <SelectValue>
                        {method === "password"
                          ? t("pendingActions:dynamic.accountPassword")
                          : method === "totp"
                            ? t("pendingActions:copy.2908b4e9c428")
                            : method === "backup_code"
                              ? t("pendingActions:copy.2a8367498e23")
                              : method === "email_otp"
                                ? t("identityConnections:stepUp.emailOtp")
                                : t(
                                    "identityConnections:stepUp.ssoPromptLogin",
                                  )}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {availableMethods.map((availableMethod) => (
                        <SelectItem
                          key={availableMethod}
                          value={availableMethod}
                        >
                          {availableMethod === "password"
                            ? t("pendingActions:dynamic.accountPassword")
                            : availableMethod === "totp"
                              ? t("pendingActions:copy.2908b4e9c428")
                              : availableMethod === "backup_code"
                                ? t("pendingActions:copy.2a8367498e23")
                                : availableMethod === "email_otp"
                                  ? t("identityConnections:stepUp.emailOtp", {
                                      defaultValue: "Email code",
                                    })
                                  : t(
                                      "identityConnections:stepUp.ssoPromptLogin",
                                    )}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {availableMethods.length > 0 &&
                availableMethods.includes(effectiveMethod) &&
                (effectiveMethod === "sso_prompt_login" ? (
                  <p className="text-sm text-muted-foreground">
                    {t("identityConnections:stepUp.ssoPromptLoginDescription")}
                  </p>
                ) : (
                  <div className="space-y-2">
                    <Label htmlFor="pending-action-step-up-secret">
                      {effectiveMethod === "email_otp"
                        ? t("identityConnections:stepUp.emailOtp", {
                            defaultValue: "Email code",
                          })
                        : t(
                            effectiveMethod === "password"
                              ? "pendingActions:dynamic.accountPassword"
                              : effectiveMethod === "totp"
                                ? "pendingActions:dynamic.authenticatorCode"
                                : "pendingActions:dynamic.backupCode",
                          )}
                    </Label>
                    <div className="flex flex-wrap items-center gap-2">
                      {effectiveMethod === "email_otp" ? (
                        <SegmentedOtpInput
                          disabled={
                            sendingEmailCode ||
                            submitting ||
                            approvePendingForCurrent
                          }
                          id="pending-action-step-up-secret"
                          onChange={setSecret}
                          value={secret}
                        />
                      ) : (
                        <Input
                          id="pending-action-step-up-secret"
                          type={
                            effectiveMethod === "password" ? "password" : "text"
                          }
                          autoComplete={
                            effectiveMethod === "password"
                              ? "current-password"
                              : "one-time-code"
                          }
                          inputMode={
                            effectiveMethod === "totp" ? "numeric" : undefined
                          }
                          value={secret}
                          onChange={(event) => setSecret(event.target.value)}
                        />
                      )}
                      {effectiveMethod === "email_otp" ? (
                        <Button
                          type="button"
                          variant="outline"
                          className="tabular-nums"
                          disabled={
                            sendingEmailCode ||
                            submitting ||
                            approvePendingForCurrent ||
                            resendCooldown > 0
                          }
                          onClick={async () => {
                            if (
                              sendingEmailCodeRef.current ||
                              submittingRef.current ||
                              submitting ||
                              approvePendingForCurrent ||
                              resendCooldown > 0 ||
                              getRemainingCooldown() > 0
                            )
                              return;
                            sendingEmailCodeRef.current = true;
                            setError(null);
                            const captured = actionLifecycle.capture();
                            setSendingEmailCode(true);
                            try {
                              const sent = await sendPendingActionEmailOtp(id);
                              if (!actionLifecycle.isCurrent(captured)) return;
                              setSecret("");
                              setResendCooldown(30);
                              setEmailChallenge({
                                challengeId: sent.challengeId,
                                nonce: sent.nonce,
                                expiresAtMs: resolveEmailChallengeExpiresAtMs(
                                  sent.expiresAt,
                                  sent.serverDate,
                                ),
                              });
                            } catch (err) {
                              if (!actionLifecycle.isCurrent(captured)) return;
                              setSecret("");
                              setEmailChallenge(null);
                              if (
                                err instanceof HttpError &&
                                err.status === 429
                              ) {
                                setResendCooldown(
                                  retryAfterFromError(err) ??
                                    DEFAULT_RATE_LIMIT_SECONDS,
                                );
                                setError(
                                  t("pendingActions:rateLimited", {
                                    seconds:
                                      retryAfterFromError(err) ??
                                      DEFAULT_RATE_LIMIT_SECONDS,
                                  }),
                                );
                              } else {
                                setError(
                                  err instanceof Error
                                    ? err.message
                                    : "Unable to send verification code",
                                );
                              }
                            } finally {
                              if (actionLifecycle.isCurrent(captured)) {
                                sendingEmailCodeRef.current = false;
                                setSendingEmailCode(false);
                              }
                            }
                          }}
                        >
                          {activeEmailChallenge
                            ? t("identityConnections:stepUp.resend")
                            : t("identityConnections:stepUp.sendCode")}
                          {resendCooldown > 0 && ` (${resendCooldown}s)`}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ))}
              {!factor.isLoading && factorUnavailable && (
                <Alert variant="error">
                  <AlertTitle>
                    {t("pendingActions:copy.02c7fa45ff1a")}
                  </AlertTitle>
                  <AlertDescription className="space-y-2">
                    <p>{t("pendingActions:copy.8a8c6877113f")}</p>
                    <a
                      className="inline-block text-sm font-medium underline underline-offset-4"
                      href={routes.accountSecurity.path}
                    >
                      {t("identityConnections:stepUp.setupAuthenticator")}
                    </a>
                  </AlertDescription>
                </Alert>
              )}
            </>
          )}
          {!isDialog && actionButtons}
        </div>
      )}
      {isPending && !canApprove && (
        <Alert>
          <AlertTitle>{t("pendingActions:copy.e76b511b0a44")}</AlertTitle>
          <AlertDescription>
            {t("pendingActions:copy.d3d84fb23a45")}
          </AlertDescription>
        </Alert>
      )}
      {!isPending && !isDialog && (
        <Link to={routes.pendingActions.path as never}>
          {t("pendingActions:copy.c4c695a8da8e")}
        </Link>
      )}
    </>
  );

  if (isDialog)
    return (
      <>
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
          <DialogDescription>{requestedFrom}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">{content}</div>
        </DialogPanel>
        {canApprove && <DialogFooter>{actionButtons}</DialogFooter>}
      </>
    );

  const isDestructiveAction =
    action.data.action === "delete" ||
    isBulkDeletion ||
    isHardPurge ||
    isImportChunk ||
    isImportRun;
  const SummaryIcon = isDestructiveAction ? Trash2 : ShieldAlert;

  return (
    <div className="flex min-h-full w-full max-w-[960px] flex-col gap-6">
      <PageTitle title={t("pendingActions:copy.a93eb80c8601")} />
      <header className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className={
            isDestructiveAction
              ? "grid size-8 shrink-0 place-items-center rounded-[10px] bg-destructive/10 text-destructive-foreground sm:size-9"
              : "grid size-8 shrink-0 place-items-center rounded-[10px] bg-warning/10 text-warning-foreground sm:size-9"
          }
        >
          <SummaryIcon className="size-[18px]" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <h1 className="text-xl/7 font-semibold tracking-tight">{heading}</h1>
          <p className="text-sm/5.5 text-muted-foreground">{requestedFrom}</p>
        </div>
      </header>
      <Card>
        <CardContent className="space-y-4 p-4 sm:p-5">{content}</CardContent>
      </Card>
    </div>
  );
}
