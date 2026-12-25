import { createHash } from "node:crypto";

export type PendingActionKind =
  | "delete"
  | "bulk_delete"
  | "purge"
  | "mcp_destructive";

export type ConfirmationKind =
  | "click"
  | "typed_name"
  | "typed_count"
  | "typed_count_step_up"
  | "typed_name_step_up";

export type PendingActionScope = {
  workspace_id: string | null;
  project_id: string | null;
  organisation_id: string | null;
};

export type PendingActionPayloadInput = PendingActionScope & {
  action: PendingActionKind;
  route_key: string;
  target_type: string;
  target_ids: readonly string[];
  confirmation_required: ConfirmationKind;
  /** Intent bound only for PA-14's approval-decision pending action. */
  mcp_decision?: McpApprovalDecision;
  /** Intent for an approved remote MCP workspace membership write. */
  mcp_workspace_access?: McpWorkspaceAccess;
};

export type PendingActionPayload = PendingActionScope & {
  action: PendingActionKind;
  route_key: string;
  target_type: string;
  target_ids: string[];
  confirmation_required: ConfirmationKind;
  /** Absent from all legacy payloads, preserving their existing hashes. */
  mcp_decision?: McpApprovalDecision;
  /** Absent from all legacy payloads; only remote workspace-access actions use it. */
  mcp_workspace_access?: McpWorkspaceAccess;
};

export type McpApprovalDecision = {
  action: "approve" | "reject";
  note: string | null;
};

export type McpWorkspaceAccess =
  | {
      kind: "workspace_member_add";
      user_id: string;
      role: string;
    }
  | {
      kind: "workspace_invitation";
      email: string;
      role: string;
      resend: boolean;
      invitation_id: string | null;
    };

export type McpWorkspaceAccessRequest =
  | {
      kind: "workspace_member_add";
      user_id: string;
      role: string;
    }
  | {
      kind: "workspace_invitation";
      email: string;
      role?: string;
      resend: boolean;
    };

export const MCP_APPROVAL_DECISION_ROUTE =
  "POST /api/approvals/{id}/decide" as const;

export const MCP_WORKSPACE_MEMBER_ADD_ROUTE =
  "POST /api/workspace/{workspaceId}/members" as const;

export const MCP_WORKSPACE_INVITATION_ROUTE =
  "POST /api/workspace/{workspaceId}/invitations" as const;

function canonicalMcpApprovalDecision(
  input: PendingActionPayloadInput,
): McpApprovalDecision | undefined {
  const isDecisionTarget =
    input.action === "mcp_destructive" &&
    input.target_type === "approval_decision" &&
    input.route_key === MCP_APPROVAL_DECISION_ROUTE;
  if (!isDecisionTarget && input.mcp_decision === undefined) return undefined;
  if (!isDecisionTarget || input.mcp_decision === undefined) {
    throw new TypeError(
      "MCP approval intent is supported only by its registered pending-action target",
    );
  }
  const decision = input.mcp_decision as McpApprovalDecision;
  if (
    !decision ||
    typeof decision !== "object" ||
    Array.isArray(decision) ||
    Object.keys(decision).sort().join(",") !== "action,note" ||
    !["approve", "reject"].includes(decision.action) ||
    !(decision.note === null || typeof decision.note === "string") ||
    (typeof decision.note === "string" && decision.note.length > 4000)
  ) {
    throw new TypeError("MCP approval intent is malformed");
  }
  return { action: decision.action, note: decision.note };
}

function canonicalMcpWorkspaceAccess(
  input: PendingActionPayloadInput,
): McpWorkspaceAccess | undefined {
  const isMemberTarget =
    input.action === "mcp_destructive" &&
    input.target_type === "workspace_member_add" &&
    input.route_key === MCP_WORKSPACE_MEMBER_ADD_ROUTE;
  const isInvitationTarget =
    input.action === "mcp_destructive" &&
    input.target_type === "workspace_invitation" &&
    input.route_key === MCP_WORKSPACE_INVITATION_ROUTE;
  const isWorkspaceAccessTarget = isMemberTarget || isInvitationTarget;
  if (!isWorkspaceAccessTarget && input.mcp_workspace_access === undefined) {
    return undefined;
  }
  if (
    !isWorkspaceAccessTarget ||
    input.mcp_workspace_access === undefined ||
    input.confirmation_required !== "click" ||
    !input.workspace_id ||
    input.project_id !== null ||
    input.organisation_id !== null
  ) {
    throw new TypeError(
      "MCP workspace access intent is supported only by its registered pending-action targets",
    );
  }

  const access = input.mcp_workspace_access as McpWorkspaceAccess;
  const expectedKeys = isMemberTarget
    ? "kind,role,user_id"
    : "email,invitation_id,kind,resend,role";
  if (
    !access ||
    typeof access !== "object" ||
    Array.isArray(access) ||
    Object.keys(access).sort().join(",") !== expectedKeys ||
    typeof access.role !== "string" ||
    access.role.length === 0
  ) {
    throw new TypeError("MCP workspace access intent is malformed");
  }

  let secondTargetId: string;
  if (isMemberTarget) {
    if (
      access.kind !== "workspace_member_add" ||
      typeof access.user_id !== "string" ||
      access.user_id.length === 0
    ) {
      throw new TypeError("MCP workspace access intent is malformed");
    }
    secondTargetId = access.user_id;
  } else {
    if (
      access.kind !== "workspace_invitation" ||
      typeof access.email !== "string" ||
      !access.email ||
      typeof access.resend !== "boolean" ||
      !(
        access.invitation_id === null ||
        (typeof access.invitation_id === "string" &&
          access.invitation_id.length > 0)
      ) ||
      access.resend !== (access.invitation_id !== null)
    ) {
      throw new TypeError("MCP workspace access intent is malformed");
    }
    const normalizedEmail = access.email.trim().toLowerCase();
    if (normalizedEmail !== access.email) {
      throw new TypeError("MCP invitation email must be normalized");
    }
    secondTargetId = createHash("sha256")
      .update(normalizedEmail, "utf8")
      .digest("hex");
  }

  if (
    input.target_ids.length !== 2 ||
    input.target_ids[0] !== input.workspace_id ||
    input.target_ids[1] !== secondTargetId
  ) {
    throw new TypeError("MCP workspace access target ids do not match intent");
  }
  return access;
}

function canonicalJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError("Non-finite payload number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value !== "object") {
    throw new TypeError("Pending-action payload must be JSON data");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("Pending-action payload must contain plain objects");
  }
  const object = value as Record<string, unknown>;
  const entries = Object.keys(object)
    .sort()
    .map((key) => {
      const member = object[key];
      if (member === undefined) {
        throw new TypeError("Pending-action payload cannot contain undefined");
      }
      return `${JSON.stringify(key)}:${canonicalJson(member)}`;
    });
  return `{${entries.join(",")}}`;
}

/**
 * PA-4/PA-6 canonical payload. MCP workspace-access targets keep their bound
 * workspace-first order; other targets remain order-independent.
 */
export function canonicalPendingActionPayload(
  input: PendingActionPayloadInput,
): PendingActionPayload {
  const mcpDecision = canonicalMcpApprovalDecision(input);
  const mcpWorkspaceAccess = canonicalMcpWorkspaceAccess(input);
  const targetIds = mcpWorkspaceAccess
    ? [...input.target_ids]
    : [...input.target_ids].sort();
  if (targetIds.length === 0 || targetIds.some((id) => id.length === 0)) {
    throw new TypeError("A pending action must name at least one target id");
  }
  if (new Set(targetIds).size !== targetIds.length) {
    throw new TypeError("A pending action cannot contain duplicate target ids");
  }
  return {
    action: input.action,
    route_key: input.route_key,
    target_type: input.target_type,
    target_ids: targetIds,
    workspace_id: input.workspace_id,
    project_id: input.project_id,
    organisation_id: input.organisation_id,
    confirmation_required: input.confirmation_required,
    ...(mcpDecision ? { mcp_decision: mcpDecision } : {}),
    ...(mcpWorkspaceAccess ? { mcp_workspace_access: mcpWorkspaceAccess } : {}),
  };
}

export function hashPendingActionPayload(
  payload: PendingActionPayload,
): string {
  return createHash("sha256")
    .update(canonicalJson(payload), "utf8")
    .digest("hex");
}

/** PA's server-selected confirmation ladder. Unknown target types receive the
 * documented ordinary single-record click confirmation. */
export function requiredConfirmation(input: {
  action: PendingActionKind;
  targetType: string;
  targetCount: number;
}): ConfirmationKind {
  if (input.action === "purge") return "typed_name_step_up";
  if (input.action === "bulk_delete") {
    return input.targetCount > 50 ? "typed_count_step_up" : "typed_count";
  }
  if (input.action === "mcp_destructive") return "click";
  if (input.action === "delete" && input.targetType === "team")
    return "typed_name";
  if (
    input.targetType === "project" ||
    input.targetType === "workspace" ||
    input.targetType === "organisation" ||
    input.targetType === "api_key" ||
    input.targetType === "webhook" ||
    input.targetType === "identity_connection" ||
    input.targetType === "user" ||
    input.targetType.startsWith("auth.")
  ) {
    return "typed_name_step_up";
  }
  return "click";
}
