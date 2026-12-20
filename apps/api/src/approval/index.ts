import type { Capability } from "@taskdesk/permissions";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { clientIpForContext } from "../api-key/enforce";
import {
  type AuditRequestContext,
  auditRequestContext,
} from "../audit/request-context";
import {
  customerPortalOnFor,
  customerPortalScope,
} from "../feature-flag/enforce";
import { isCurrentInstanceAdmin } from "../instance/observability/audit-failure-notifier";
import { revalidateParked200Replay } from "../middleware/replay-revalidation";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
} from "../openapi";
import { requestMcpApprovalDecision } from "../pending-action/mcp-approval-decision";
import { isCustomerSidePerson } from "../utils/is-customer-principal";
import { markReach } from "../utils/reach-mark";
import { requireSessionOnly } from "../utils/require-session-only";
import { requireWorkItemReach } from "../work-item/require-work-item-reach";
import {
  approvalCandidates,
  approvalRequestContext,
} from "./authoring-service";
import {
  approvalIdEvidence,
  approvalWorkItemEvidence,
  portalListEvidence,
} from "./evidence";
import {
  revalidateCreateApprovalReplay,
  revalidateDecideApprovalReplay,
  revalidateDecidePortalApprovalReplay,
  revalidateWithdrawApprovalReplay,
} from "./replay";
import {
  canWithdrawApproval,
  hasApprovalCapability,
  hasPortalApprovalDecideCapability,
  hasWorkItemReach,
  isCabTeamMember,
  listApprovalRows,
  listApprovalsForPerson,
  loadApprovalTargetByApprovalId,
  loadApprovalTargetByKey,
  resolveApprovalIdentity,
  resolveApprovalIdentityIfActive,
} from "./repository";
import {
  approvalCandidatesQuery,
  approvalCandidatesSchema,
  approvalIdParam,
  approvalListResponseSchema,
  approvalRequestContextSchema,
  createApprovalBody,
  decideApprovalBody,
  mcpApprovalDecisionRequestSchema,
  workItemKeyParam,
} from "./schema";
import { createApproval, decideApproval, withdrawApproval } from "./service";

function actorType(apiKey: unknown): "person" | "api_key" {
  return apiKey ? "api_key" : "person";
}

async function requestApprovalIdentity(c: Context) {
  const session = c.get("session") as { impersonatedBy?: string | null } | null;
  return resolveApprovalIdentity(
    c.get("userId"),
    c.get("apiKey"),
    session?.impersonatedBy,
  );
}

function responseRow(row: {
  id: string;
  workItemId: string;
  workItemKey: string;
  workItemTitle: string;
  transitionId: string;
  kind: string;
  state: string;
  createdAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  decisionNote: string | null;
  requesterId: string;
  requesterName: string | null;
  approverId: string;
  approverName: string | null;
  approverReachLost: boolean;
  canWithdraw: boolean;
}) {
  return {
    id: row.id,
    workItemId: row.workItemId,
    workItemKey: row.workItemKey,
    workItemTitle: row.workItemTitle,
    transitionId: row.transitionId,
    kind: row.kind as "customer" | "cab",
    state: row.state as
      | "pending"
      | "approved"
      | "rejected"
      | "expired"
      | "withdrawn",
    requester: { id: row.requesterId, displayName: row.requesterName },
    approver: { id: row.approverId, displayName: row.approverName },
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decisionNote: row.decisionNote,
    approverReachLost: row.approverReachLost,
    canWithdraw: row.canWithdraw,
  };
}

async function formatApproval(
  row:
    | Awaited<ReturnType<typeof listApprovalRows>>[number]
    | Awaited<ReturnType<typeof listApprovalsForPerson>>[number],
  viewer: Awaited<ReturnType<typeof resolveApprovalIdentity>>,
  knownTarget?: Awaited<ReturnType<typeof loadApprovalTargetByKey>>,
) {
  const target = knownTarget;
  if (!target) throw new Error("Approval formatting requires a scoped target");
  const approverIdentity = row.approverUserId
    ? row.approverUserId === viewer.userId
      ? viewer
      : await resolveApprovalIdentityIfActive(row.approverUserId)
    : null;
  const approverReachLost =
    row.state === "pending" &&
    (!approverIdentity || !(await hasWorkItemReach(approverIdentity, target)));
  const withdrawal = await canWithdrawApproval(row, viewer, target, {
    allowInstanceAdmin: true,
  });
  return responseRow({
    ...row,
    approverReachLost,
    canWithdraw: withdrawal.actionable,
  });
}

/**
 * An inbox lists the caller's own addressed approvals, each re-anchored to its approval's
 * workspace. Reach is deliberately not a filter: a named approver who lost reach still sees
 * the pending approval, flagged `approverReachLost`, per the approvals edge-case table.
 */
/** The rows whose target still loads in the approval's own workspace, with that target. */
async function reachableApprovalRows(
  rows: Awaited<ReturnType<typeof listApprovalsForPerson>>,
  viewer: Awaited<ReturnType<typeof resolveApprovalIdentity>>,
) {
  const loaded = await Promise.all(
    rows.map(async (row) => {
      const target = await loadApprovalTargetByApprovalId(row.id, viewer);
      if (!target) return null;
      if (target.workspaceId !== row.workspaceId) return null;
      return { row, target };
    }),
  );
  return loaded.filter((entry) => entry !== null);
}

async function formatReachableApprovals(
  rows: Awaited<ReturnType<typeof listApprovalsForPerson>>,
  viewer: Awaited<ReturnType<typeof resolveApprovalIdentity>>,
) {
  return Promise.all(
    (await reachableApprovalRows(rows, viewer)).map(({ row, target }) =>
      formatApproval(row, viewer, target),
    ),
  );
}

/**
 * `GET /api/portal/approvals`: the pending customer approvals addressed to a customer.
 * P4R2-M2: approvals on a project with the customer portal off are not listed.
 */
async function listPortalApprovals(
  identity: Awaited<ReturnType<typeof resolveApprovalIdentity>>,
  projectIds?: ReadonlySet<string>,
) {
  return formatReachableApprovals(
    await portalApprovalCandidates(identity, projectIds),
    identity,
  );
}

/** Pending customer approvals addressed to the caller on a project with the portal on. */
async function portalApprovalCandidates(
  identity: Awaited<ReturnType<typeof resolveApprovalIdentity>>,
  projectIds?: ReadonlySet<string>,
) {
  const rows = await listApprovalsForPerson(identity, {
    addressedOnly: true,
    pendingOnly: true,
  });
  const portalScope = await customerPortalScope();
  return rows.filter(
    (row) =>
      row.kind === "customer" &&
      customerPortalOnFor(portalScope, row.workspaceId, row.projectId) &&
      (!projectIds || projectIds.has(row.projectId)),
  );
}

/**
 * One project id per row `GET /api/portal/approvals` lists (same filters and reach check as
 * {@link listPortalApprovals}), so S4c's per-project counts add the same approvals as
 * `GET /api/portal/home?project=KEY`.
 */
export async function portalPendingApprovalProjectIds(
  userId: string,
): Promise<string[]> {
  const identity = await resolveApprovalIdentity(userId);
  if (identity.side !== "customer") return [];
  const reachable = await reachableApprovalRows(
    await portalApprovalCandidates(identity),
    identity,
  );
  return reachable.map(({ row }) => row.projectId);
}

/**
 * The portal home's approval count: exactly the rows `GET /api/portal/approvals` lists, so the
 * dashboard figure matches the page it links to; `projectIds` narrows it to a `?project=` scope.
 */
export async function countPortalPendingApprovals(
  userId: string,
  projectIds?: ReadonlySet<string>,
): Promise<number> {
  const identity = await resolveApprovalIdentity(userId);
  if (identity.side !== "customer") return 0;
  return (await listPortalApprovals(identity, projectIds)).length;
}

async function withdrawApprovalForIdentity(input: {
  id: string;
  identity: Awaited<ReturnType<typeof resolveApprovalIdentity>>;
  actorType: "person" | "api_key";
  allowInstanceAdmin: boolean;
  audit?: AuditRequestContext;
}) {
  const target = await loadApprovalTargetByApprovalId(
    input.id,
    input.identity,
    { currentInstanceAdmin: input.allowInstanceAdmin },
  );
  if (!target) throw new HTTPException(404, { message: "Approval not found" });
  const row = (
    await listApprovalRows(
      input.identity,
      target.workItemId,
      target.workspaceId,
      input.allowInstanceAdmin,
    )
  ).find((item) => item.id === input.id);
  if (!row) throw new HTTPException(404, { message: "Approval not found" });
  const withdrawal = await canWithdrawApproval(row, input.identity, target, {
    allowInstanceAdmin: input.allowInstanceAdmin,
  });
  if (!withdrawal.authorized)
    throw new HTTPException(403, { message: "Insufficient permissions" });
  const updated = await withdrawApproval({
    approvalId: input.id,
    identity: input.identity,
    actorType: input.actorType,
    target,
    isInstanceAdmin: input.allowInstanceAdmin,
    audit: input.audit,
  });
  const fresh = (
    await listApprovalRows(
      input.identity,
      target.workItemId,
      target.workspaceId,
      input.allowInstanceAdmin,
    )
  ).find((item) => item.id === updated.id);
  if (!fresh) throw new Error("Withdrawn approval could not be reloaded");
  return formatApproval(fresh, input.identity, target);
}

// Project reach FIRST (before request validation), so an out-of-reach staff caller gets the
// same 404 for a real and a missing key instead of a 400 only a real key produces. Capability
// and the approver predicates stay with the handler. Customer-side callers go straight to
// the handler, which owns their addressed-approval rules (403 for requesting).
const staffReach = requireWorkItemReach("key", { deferCapability: true });
const staffReadReach = requireWorkItemReach("key", {
  deferCapability: true,
  allowArchivedForRead: true,
});
const approvalRequestReach = markReach(
  async (c: Context, next: Next) => {
    const userId = c.get("userId");
    if (userId && (await isCustomerSidePerson(userId))) return next();
    return staffReach(c, next);
  },
  { projectReach: true },
);
const approvalReadReach = markReach(
  async (c: Context, next: Next) => {
    const userId = c.get("userId");
    if (userId && (await isCustomerSidePerson(userId))) return next();
    return staffReadReach(c, next);
  },
  { projectReach: true },
);

const listWorkItemApprovalsRoute = createRoute({
  method: "get",
  operationId: "listWorkItemApprovals",
  path: "/work-items/{key}/approvals",
  middleware: [
    approvalReadReach,
    approvalWorkItemEvidence({ allowArchivedForRead: true }),
  ] as const,
  tags: ["Approvals"],
  summary: "List a work item's approvals",
  request: { params: workItemKeyParam },
  responses: {
    200: jsonResponse(
      "Approvals visible to this caller",
      approvalListResponseSchema,
    ),
    401: errorResponse("Authentication required"),
    404: errorResponse("Work item not found or outside caller reach"),
  },
});

const approvalRequestContextRoute = createRoute({
  method: "get",
  operationId: "getApprovalRequestContext",
  path: "/work-items/{key}/approval-request-context",
  middleware: [approvalRequestReach, approvalWorkItemEvidence()] as const,
  tags: ["Approvals"],
  summary: "Load current approval authoring options",
  request: { params: workItemKeyParam },
  responses: {
    200: jsonResponse("Current request options", approvalRequestContextSchema),
    401: errorResponse("Authentication required"),
    403: errorResponse("Staff read authority required"),
    404: errorResponse("Work item not found"),
  },
});
const approvalCandidatesRoute = createRoute({
  method: "get",
  operationId: "listApprovalCandidates",
  path: "/work-items/{key}/approval-candidates",
  middleware: [approvalRequestReach, approvalWorkItemEvidence()] as const,
  tags: ["Approvals"],
  summary: "List eligible approvers with current work item reach",
  request: { params: workItemKeyParam, query: approvalCandidatesQuery },
  responses: {
    200: jsonResponse("Eligible approvers", approvalCandidatesSchema),
    400: errorResponse("Invalid candidate query"),
    401: errorResponse("Authentication required"),
    403: errorResponse("Approval request authority required"),
    404: errorResponse("Work item or enabled requests unavailable"),
  },
});

const createWorkItemApprovalRoute = createRoute({
  method: "post",
  operationId: "createWorkItemApproval",
  path: "/work-items/{key}/approvals",
  middleware: [
    revalidateParked200Replay(revalidateCreateApprovalReplay),
    approvalRequestReach,
    approvalWorkItemEvidence(),
  ] as const,
  tags: ["Approvals"],
  summary: "Request a work-item approval",
  request: {
    params: workItemKeyParam,
    body: {
      required: true,
      content: { "application/json": { schema: createApprovalBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "Created approval",
      approvalListResponseSchema.shape.approvals.element,
    ),
    400: errorResponse("Invalid request"),
    401: errorResponse("Authentication required"),
    403: errorResponse("Missing approval request capability"),
    404: errorResponse("Work item not found or outside caller reach"),
    409: errorResponse("Approval replay result unavailable"),
    422: errorResponse("Approval request violates the approval contract"),
  },
});

const decideApprovalRoute = createRoute({
  method: "post",
  operationId: "decideApproval",
  path: "/approvals/{id}/decide",
  middleware: [
    revalidateParked200Replay(revalidateDecideApprovalReplay),
    approvalIdEvidence(),
  ] as const,
  tags: ["Approvals"],
  summary: "Decide an approval",
  request: {
    params: approvalIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: decideApprovalBody } },
    },
  },
  responses: {
    202: jsonResponse(
      "MCP approval decision opened as a pending action for the key owner",
      mcpApprovalDecisionRequestSchema,
    ),
    200: jsonResponse(
      "Decision recorded",
      approvalListResponseSchema.shape.approvals.element,
    ),
    400: errorResponse("Invalid request"),
    401: errorResponse("Authentication required"),
    403: errorResponse(
      "Caller is not the named eligible approver or has no current authority",
    ),
    404: errorResponse("Approval not found"),
    409: errorResponse(
      "Approval is no longer pending or its replay receipt is unavailable",
    ),
    422: errorResponse("Rejected decisions require a non-empty note"),
  },
});

const withdrawApprovalRoute = createRoute({
  method: "post",
  operationId: "withdrawApproval",
  path: "/approvals/{id}/withdraw",
  middleware: [
    revalidateParked200Replay(revalidateWithdrawApprovalReplay),
    approvalIdEvidence(),
  ] as const,
  tags: ["Approvals"],
  summary: "Withdraw an approval request",
  request: { params: approvalIdParam },
  responses: {
    200: jsonResponse(
      "Approval withdrawn",
      approvalListResponseSchema.shape.approvals.element,
    ),
    401: errorResponse("Authentication required"),
    403: errorResponse("Caller may not withdraw this approval"),
    404: errorResponse("Approval not found"),
    409: errorResponse(
      "Approval is no longer pending or its replay receipt is unavailable",
    ),
  },
});

const withdrawApprovalAsAdminRoute = createRoute({
  method: "post",
  operationId: "withdrawApprovalAsInstanceAdmin",
  path: "/admin/approvals/{id}/withdraw",
  tags: ["Approvals"],
  summary: "Withdraw an approval as an instance administrator",
  middleware: [requireSessionOnly()] as const,
  request: { params: approvalIdParam },
  responses: {
    200: jsonResponse(
      "Approval withdrawn",
      approvalListResponseSchema.shape.approvals.element,
    ),
    401: errorResponse("Authentication required"),
    403: errorResponse("Instance administrator session required"),
    404: errorResponse("Approval not found"),
    409: errorResponse("Approval is no longer pending"),
  },
});

const listMyApprovalsRoute = createRoute({
  method: "get",
  operationId: "listMyApprovals",
  path: "/me/approvals",
  tags: ["Approvals"],
  summary: "List approvals addressed to me",
  responses: {
    200: jsonResponse(
      "Approvals addressed to this person",
      approvalListResponseSchema,
    ),
    401: errorResponse("Authentication required"),
  },
});

const listPortalApprovalsRoute = createRoute({
  method: "get",
  operationId: "listPortalApprovals",
  path: "/portal/approvals",
  middleware: [portalListEvidence()] as const,
  tags: ["Portal approvals"],
  summary: "List customer approvals addressed to me",
  responses: {
    200: jsonResponse(
      "Customer approvals addressed to this person",
      approvalListResponseSchema,
    ),
    401: errorResponse("Authentication required"),
    403: errorResponse("Customer portal identity required"),
  },
});

const decidePortalApprovalRoute = createRoute({
  method: "post",
  operationId: "decidePortalApproval",
  path: "/portal/approvals/{id}/decide",
  middleware: [
    revalidateParked200Replay(revalidateDecidePortalApprovalReplay),
    approvalIdEvidence({ portal: true }),
  ] as const,
  tags: ["Portal approvals"],
  summary: "Decide a customer approval",
  request: {
    params: approvalIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: decideApprovalBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "Decision recorded",
      approvalListResponseSchema.shape.approvals.element,
    ),
    401: errorResponse("Authentication required"),
    403: errorResponse("Customer approval addressed to this person required"),
    404: errorResponse("Approval not found"),
  },
});

function approvalRouter() {
  return apiRouter()
    .openapi(listWorkItemApprovalsRoute, async (c) => {
      const identity = await requestApprovalIdentity(c);
      const target = await loadApprovalTargetByKey(
        identity,
        c.req.valid("param").key,
        undefined,
        identity.side === "staff" ? { allowArchivedForRead: true } : {},
      );
      if (!(await hasWorkItemReach(identity, target))) {
        throw new HTTPException(404, { message: "Work item not found" });
      }
      if (
        identity.side === "staff" &&
        !hasApprovalCapability(identity, "work_item:read" as Capability, target)
      ) {
        throw new HTTPException(403, { message: "Insufficient permissions" });
      }
      const rows = await listApprovalRows(
        identity,
        target.workItemId,
        target.workspaceId,
        false,
        identity.side === "staff" ? { allowArchivedForRead: true } : {},
      );
      const visible =
        identity.side === "customer"
          ? rows.filter(
              (row) =>
                row.approverId === identity.personId ||
                row.requesterId === identity.personId,
            )
          : rows;
      const approvals = await Promise.all(
        visible.map((row) => formatApproval(row, identity, target)),
      );
      return c.json({ approvals }, 200);
    })
    .openapi(approvalRequestContextRoute, async (c) =>
      c.json(
        (
          await approvalRequestContext(
            await requestApprovalIdentity(c),
            c.req.valid("param").key,
          )
        ).context,
        200,
      ),
    )
    .openapi(approvalCandidatesRoute, async (c) =>
      c.json(
        await approvalCandidates(
          await requestApprovalIdentity(c),
          c.req.valid("param").key,
          c.req.valid("query"),
        ),
        200,
      ),
    )
    .openapi(createWorkItemApprovalRoute, async (c) => {
      const identity = await requestApprovalIdentity(c);
      if (identity.side !== "staff")
        throw new HTTPException(403, { message: "Staff only" });
      const target = await loadApprovalTargetByKey(
        identity,
        c.req.valid("param").key,
      );
      if (!(await hasWorkItemReach(identity, target))) {
        throw new HTTPException(404, { message: "Work item not found" });
      }
      if (
        !hasApprovalCapability(
          identity,
          "approval:request" as Capability,
          target,
        )
      ) {
        throw new HTTPException(403, { message: "Insufficient permissions" });
      }
      const body = c.req.valid("json");
      if (
        body.kind === "cab" &&
        !hasApprovalCapability(
          identity,
          "approval:request_cab" as Capability,
          target,
        )
      ) {
        throw new HTTPException(403, { message: "Insufficient permissions" });
      }
      const row = await createApproval({
        targetKey: target.workItemKey,
        identity,
        actorType: actorType(c.get("apiKey")),
        transitionId: body.transitionId,
        kind: body.kind,
        approverId: body.approverId,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : undefined,
        audit: auditRequestContext(c),
      });
      const rows = await listApprovalRows(
        identity,
        target.workItemId,
        target.workspaceId,
      );
      const created = rows.find((candidate) => candidate.id === row.id);
      if (!created) throw new Error("Created approval could not be reloaded");
      return c.json(await formatApproval(created, identity, target), 200);
    })
    .openapi(decideApprovalRoute, async (c) => {
      const identity = await requestApprovalIdentity(c);
      const id = c.req.valid("param").id;
      const apiKey = c.get("apiKey") as { id: string } | undefined;
      const body = c.req.valid("json");
      if (apiKey) {
        const pending = await requestMcpApprovalDecision({
          approvalId: id,
          identity,
          apiKey,
          decision: { action: body.action, note: body.note ?? null },
          actorIp: clientIpForContext(c),
          userAgent: c.req.header("user-agent") ?? null,
        });
        return c.json(mcpApprovalDecisionRequestSchema.parse(pending), 202);
      }
      const session = c.get("session") as {
        id?: string;
        impersonatedBy?: string | null;
      } | null;
      if (!session?.id || session.impersonatedBy) {
        throw new HTTPException(403, { message: "session_required" });
      }
      if (identity.credential !== "session") {
        throw new HTTPException(403, { message: "session_required" });
      }
      const target = await loadApprovalTargetByApprovalId(id, identity);
      if (!target)
        throw new HTTPException(404, { message: "Approval not found" });
      if (
        !hasApprovalCapability(
          identity,
          "approval:decide" as Capability,
          target,
        )
      ) {
        throw new HTTPException(403, { message: "Insufficient permissions" });
      }
      const row = (
        await listApprovalRows(identity, target.workItemId, target.workspaceId)
      ).find((item) => item.id === id);
      if (!row) throw new HTTPException(404, { message: "Approval not found" });
      const isCabMember =
        row.kind === "cab"
          ? await isCabTeamMember(
              identity,
              identity.userId,
              target.workspaceId,
              target.workItemId,
            )
          : false;
      if (
        row.kind === "cab" &&
        !hasApprovalCapability(
          identity,
          "approval:decide_cab" as Capability,
          target,
        )
      ) {
        throw new HTTPException(403, { message: "Insufficient permissions" });
      }
      const updated = await decideApproval({
        approvalId: id,
        identity,
        actorType: actorType(c.get("apiKey")),
        action: body.action,
        note: body.note ?? null,
        isCabMember,
        target,
        audit: auditRequestContext(c),
      });
      const fresh = (
        await listApprovalRows(identity, target.workItemId, target.workspaceId)
      ).find((item) => item.id === updated.id);
      if (!fresh) throw new Error("Decided approval could not be reloaded");
      return c.json(await formatApproval(fresh, identity, target), 200);
    })
    .openapi(withdrawApprovalRoute, async (c) => {
      const identity = await requestApprovalIdentity(c);
      const approval = await withdrawApprovalForIdentity({
        id: c.req.valid("param").id,
        identity,
        actorType: actorType(c.get("apiKey")),
        allowInstanceAdmin: false,
        audit: auditRequestContext(c),
      });
      return c.json(approval, 200);
    })
    .openapi(withdrawApprovalAsAdminRoute, async (c) => {
      const userId = c.get("userId");
      if (!(await isCurrentInstanceAdmin(userId)))
        throw new HTTPException(403, {
          message: "Instance administrator session required",
        });
      const identity = await resolveApprovalIdentity(
        userId,
        undefined,
        (c.get("session") as { impersonatedBy?: string | null } | null)
          ?.impersonatedBy,
      );
      const approval = await withdrawApprovalForIdentity({
        id: c.req.valid("param").id,
        identity,
        actorType: "person",
        allowInstanceAdmin: true,
        audit: auditRequestContext(c),
      });
      return c.json(approval, 200);
    })
    .openapi(listMyApprovalsRoute, async (c) => {
      const identity = await requestApprovalIdentity(c);
      const rows = await listApprovalsForPerson(identity, {
        addressedOnly: true,
        pendingOnly: true,
      });
      const approvals = await formatReachableApprovals(rows, identity);
      return c.json({ approvals }, 200);
    })
    .openapi(listPortalApprovalsRoute, async (c) => {
      const identity = await requestApprovalIdentity(c);
      if (identity.side !== "customer")
        throw new HTTPException(403, {
          message: "Customer portal identity required",
        });
      const approvals = await listPortalApprovals(identity);
      return c.json({ approvals }, 200);
    })
    .openapi(decidePortalApprovalRoute, async (c) => {
      const identity = await requestApprovalIdentity(c);
      if (identity.side !== "customer")
        throw new HTTPException(403, {
          message: "Customer portal identity required",
        });
      const id = c.req.valid("param").id;
      const target = await loadApprovalTargetByApprovalId(id, identity);
      // P4R2-M2: an approval on a project with the customer portal off does not exist here.
      if (
        !target ||
        !customerPortalOnFor(
          await customerPortalScope(),
          target.workspaceId,
          target.projectId,
        )
      )
        throw new HTTPException(404, { message: "Approval not found" });
      const row = (
        await listApprovalRows(identity, target.workItemId, target.workspaceId)
      ).find((item) => item.id === id);
      if (row?.kind !== "customer" || row.approverId !== identity.personId) {
        throw new HTTPException(403, {
          message: "Customer approval addressed to this person required",
        });
      }
      // The customer role is organisation-scoped (rbac.md), so `approval:decide` is evaluated
      // at the customer's organisation, not at work-item scope where no org grant applies.
      if (!hasPortalApprovalDecideCapability(identity, target)) {
        throw new HTTPException(403, { message: "Insufficient permissions" });
      }
      const body = c.req.valid("json");
      const updated = await decideApproval({
        approvalId: id,
        identity,
        actorType: "person",
        action: body.action,
        note: body.note ?? null,
        isCabMember: false,
        target,
        audit: auditRequestContext(c),
      });
      const fresh = (
        await listApprovalRows(identity, target.workItemId, target.workspaceId)
      ).find((item) => item.id === updated.id);
      if (!fresh) throw new Error("Decided approval could not be reloaded");
      return c.json(await formatApproval(fresh, identity, target), 200);
    });
}

export default approvalRouter();
