import type { JsonValue } from "@taskdesk/domain";
import { can, type ResolvedIdentity } from "@taskdesk/permissions";
import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import {
  currentInstanceAdminPredicate,
  currentProjectReachPredicate,
  currentWorkspaceReachPredicate,
} from "../database/repositories/identity-scope.repository";
import {
  apiKeyExtensionTable,
  apikeyTable,
  commentTable,
  notificationTable,
  outboxTable,
  personTable,
  prerequisiteTable,
  projectTable,
  requestTypeTable,
  requestTypeVersionTable,
  submissionTable,
  taskTable,
  userNotificationPreferenceTable,
  userTable,
  webhookTable,
  workItemTable,
  workspaceTable,
} from "../database/schema";
import { QUIET_HOURS_HOLD_KEY } from "../notification-preferences/delivery.repository";
import { resolveIdentity } from "../permissions/resolve-identity";
import type { AuthenticatedApiKey } from "../permissions/resolve-request-identity";
import {
  parseNotificationCopyDescriptor,
  renderNotificationCopyDescriptor,
  withoutNotificationCopyDescriptor,
} from "../terminology/notification-copy";
import {
  requireTerminologyLocale,
  resolveTermForm,
} from "../terminology/service";
import {
  COST_TRACKING_FEATURE_KEY,
  trackingFeatureEnabled,
} from "../time-tracking/feature";
import {
  projectAncestryFor,
  projectOwnerTeamFor,
} from "../utils/project-ancestry";
import { apiKeyCapabilitySubset } from "../utils/require-api-key-permission-scope";
import { approvalNotificationReadable } from "./approval-reach.repository";
import { customerOwnedRequestNotificationPredicate } from "./customer-request-scope";
import {
  canReadNativeInboxCandidate,
  type NativeInboxCandidate,
  nativeInboxResourceKey,
} from "./native-inbox-reach";
import {
  canReadPrerequisiteNotification,
  findPrerequisiteContexts,
  findPrerequisiteProjects,
} from "./prerequisite-reach.repository";
import {
  findCurrentNotificationResources,
  findCurrentOwnedApiKeyAutoDisableIds,
  type NativeNotificationResourceRequest,
  notificationBudgetResourceKey,
} from "./repository";
import {
  canReadSubmissionNotification,
  SUBMISSION_NOTIFICATION_KINDS,
} from "./submission-reach";
import { reachableTaskNotificationPredicate } from "./task-reach.repository";

type NotificationRow = typeof notificationTable.$inferSelect;
type NotificationCandidate = Pick<
  NotificationRow,
  | "id"
  | "userId"
  | "personId"
  | "type"
  | "isRead"
  | "resourceId"
  | "resourceType"
  | "eventId"
  | "kind"
  | "readAt"
  | "createdAt"
  | "updatedAt"
>;
type PolicyCandidate = NotificationCandidate & {
  eventKind: string | null;
  /** Exact tenant, project and budget bindings copied from the event envelope. */
  scopeWorkspaceId: string | null;
  scopeProjectId: string | null;
  budgetId: string | null;
};
export interface MaterializedNotificationRow {
  id: NotificationRow["id"];
  userId: NotificationRow["userId"];
  title: NotificationRow["title"];
  content: NotificationRow["content"];
  type: NotificationRow["type"];
  eventData: JsonValue | null;
  isRead: NotificationRow["isRead"];
  resourceId: NotificationRow["resourceId"];
  resourceType: NotificationRow["resourceType"];
  personId: NotificationRow["personId"];
  eventId: NotificationRow["eventId"];
  kind: NotificationRow["kind"];
  body: NotificationRow["body"];
  readAt: NotificationRow["readAt"];
  createdAt: NotificationRow["createdAt"];
  updatedAt: NotificationRow["updatedAt"];
}
type NativeInboxCredential = {
  apiKey?: AuthenticatedApiKey;
  impersonatedBy?: string | null;
};
type InboxExecutor = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type NotificationInboxCursor = { createdAt: Date; id: string };
type Cursor = NotificationInboxCursor;
const CANDIDATE_PAGE_SIZE = 100;
/** Marker in `event_data` of a row its owner cleared while it still had unsent mail. */
const INBOX_CLEARED_KEY = "inboxClearedAt";
export type NotificationInboxFilter =
  | "all"
  | "unread"
  | "read"
  | "mentions"
  | "assignments";

export function encodeNotificationInboxCursor(cursor: Cursor): string {
  return Buffer.from(
    JSON.stringify({
      createdAt: cursor.createdAt.toISOString(),
      id: cursor.id,
    }),
  ).toString("base64url");
}

export function decodeNotificationInboxCursor(value: string): Cursor | null {
  try {
    const decoded = JSON.parse(Buffer.from(value, "base64url").toString()) as {
      createdAt?: unknown;
      id?: unknown;
    };
    if (
      typeof decoded.createdAt !== "string" ||
      typeof decoded.id !== "string" ||
      !decoded.id.length ||
      decoded.id.length > 128
    )
      return null;
    const createdAt = new Date(decoded.createdAt);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { createdAt, id: decoded.id };
  } catch {
    return null;
  }
}

function notificationFilterPredicate(filter: NotificationInboxFilter) {
  switch (filter) {
    case "unread":
      return or(
        eq(notificationTable.isRead, false),
        isNull(notificationTable.isRead),
      );
    case "read":
      return eq(notificationTable.isRead, true);
    case "mentions":
      return or(
        eq(notificationTable.kind, "work_item.mentioned"),
        eq(notificationTable.type, "task_mention"),
      );
    case "assignments":
      return or(
        inArray(notificationTable.kind, [
          "work_item.assigned",
          "work_item.unassigned",
        ]),
        eq(notificationTable.type, "task_assignee_changed"),
      );
    case "all":
      return undefined;
  }
}

/**
 * `event_data` is PostgreSQL JSONB. The app Pool installs no custom parser;
 * node-postgres' JSONB parser uses `JSON.parse`, and Drizzle's JSONB mapper returns
 * that materialized JSON value unchanged. Narrow only this persisted JSON leaf to the
 * domain's existing JSON value type; preserve every value, including SQL/JSON null.
 */
function materializeNotification(
  row: NotificationRow,
): MaterializedNotificationRow {
  return {
    ...row,
    eventData: withoutHoldMarker(row.eventData as JsonValue | null),
  };
}

/**
 * The quiet-hours hold marker is delivery bookkeeping stored beside the event data; it is never
 * part of what a reader sees. A payload that held nothing else reads as null again.
 */
function withoutHoldMarker(eventData: JsonValue | null): JsonValue | null {
  let visible: unknown = eventData;
  if (
    visible !== null &&
    typeof visible === "object" &&
    !Array.isArray(visible) &&
    QUIET_HOURS_HOLD_KEY in visible
  ) {
    const { [QUIET_HOURS_HOLD_KEY]: _held, ...rest } = visible;
    visible = Object.keys(rest).length === 0 ? null : rest;
  }
  const stripped = withoutNotificationCopyDescriptor(visible);
  return stripped === null ? null : (stripped as JsonValue);
}

async function recipientLocale(tx: InboxExecutor, userId: string) {
  const [user] = await tx
    .select({ locale: userTable.locale })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .limit(1);
  try {
    return requireTerminologyLocale(user?.locale ?? "en-US");
  } catch {
    return requireTerminologyLocale("en-US");
  }
}

async function materializeForCurrentRecipient(
  tx: InboxExecutor,
  row: NotificationRow,
  identity: ResolvedIdentity,
  workspaceId: string | null,
  locale: string,
): Promise<MaterializedNotificationRow> {
  const materialized = materializeNotification(row);
  const data = row.eventData as JsonValue | null;
  const descriptor =
    data && typeof data === "object" && !Array.isArray(data)
      ? parseNotificationCopyDescriptor(data.systemCopy)
      : null;
  if (!descriptor) return materialized;
  const rendered = await renderNotificationCopyDescriptor(
    descriptor,
    (termKey, count) =>
      resolveTermForm({
        locale,
        audience: identity.side === "customer" ? "customer" : "agent",
        termKey,
        count,
        workspaceId,
        executor: tx,
      }),
  ).catch(() => null);
  return rendered
    ? {
        ...materialized,
        title: rendered.title,
        body: rendered.body,
        content: rendered.body,
      }
    : materialized;
}

function isSerializationFailure(error: unknown) {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 5 && current && typeof current === "object";
    depth += 1
  ) {
    const value = current as { code?: unknown; cause?: unknown };
    if (value.code === "40001") return true;
    current = value.cause;
  }
  return false;
}

/**
 * Admitted reads are the heaviest inbox reads, so only this many hold a connection at once and
 * the rest queue. `admit` itself runs on the read's transaction and takes no second connection.
 */
const MAX_ADMITTED_READS = 4;
const waitingReads: Array<() => void> = [];
let admittedReads = 0;

async function withAdmissionSlot<T>(run: () => Promise<T>): Promise<T> {
  if (admittedReads < MAX_ADMITTED_READS) admittedReads += 1;
  else await new Promise<void>((resolve) => waitingReads.push(resolve));
  try {
    return await run();
  } finally {
    // A finished read hands its slot to the next one in line.
    const next = waitingReads.shift();
    if (next) next();
    else admittedReads -= 1;
  }
}

async function inboxTransaction<T>(
  operation: (tx: InboxExecutor) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await db.transaction(
        async (tx) => {
          // The reach predicates make thousands of small expressions, and JIT-compiling them
          // took seconds for queries that run in milliseconds.
          await tx.execute(sql`SET LOCAL jit = off`);
          return operation(tx);
        },
        { isolationLevel: "repeatable read" },
      );
    } catch (error) {
      if (!isSerializationFailure(error) || attempt === 2) throw error;
    }
  }
  throw new Error("Notification inbox transaction exhausted its retries");
}

/** Only resource classes with a current closed policy may enter an inbox candidate page. */
function registeredNotificationResource() {
  return or(
    eq(notificationTable.resourceType, "task"),
    eq(notificationTable.resourceType, "approval"),
    eq(notificationTable.resourceType, "work_item"),
    eq(notificationTable.resourceType, "comment"),
    eq(notificationTable.resourceType, "workspace"),
    eq(notificationTable.resourceType, "pending_action"),
    eq(notificationTable.resourceType, "instance"),
    eq(notificationTable.resourceType, "person"),
    eq(notificationTable.resourceType, "submission"),
    eq(notificationTable.resourceType, "project"),
    eq(notificationTable.resourceType, "prerequisite"),
    eq(notificationTable.resourceType, "webhook"),
    eq(notificationTable.resourceType, "api_key"),
    sql`false`,
  );
}

function taskNotificationReadable(
  userId: string,
  executor: InboxExecutor,
  credentialCanReadTask?: boolean,
) {
  return or(
    ne(notificationTable.resourceType, "task"),
    credentialCanReadTask === undefined
      ? reachableTaskNotificationPredicate(userId, true, executor)
      : reachableTaskNotificationPredicate(
          userId,
          credentialCanReadTask,
          executor,
        ),
  );
}

// `created_at` is written by `defaultNow()` (microseconds) but the keyset cursor round-trips
// through a JS Date (milliseconds): comparing raw values would SKIP rows that share the
// boundary millisecond (every row of one fan-out transaction shares now()). The predicate and
// every ORDER BY that feeds a cursor use the millisecond-truncated value instead.
const createdAtMs = sql`date_trunc('milliseconds', ${notificationTable.createdAt})`;

function cursorPredicate(cursor?: Cursor) {
  return cursor
    ? or(
        sql`${createdAtMs} < ${cursor.createdAt}`,
        and(
          sql`${createdAtMs} = ${cursor.createdAt}`,
          lt(notificationTable.id, cursor.id),
        ),
      )
    : undefined;
}

function notCleared() {
  return sql`${notificationTable.eventData}->>${INBOX_CLEARED_KEY} IS NULL`;
}

function bindSameRow(row: NotificationCandidate) {
  return and(
    eq(notificationTable.id, row.id),
    eq(notificationTable.userId, row.userId),
    eq(notificationTable.type, row.type),
    row.personId === null
      ? isNull(notificationTable.personId)
      : eq(notificationTable.personId, row.personId),
    row.resourceType === null
      ? isNull(notificationTable.resourceType)
      : eq(notificationTable.resourceType, row.resourceType),
    row.resourceId === null
      ? isNull(notificationTable.resourceId)
      : eq(notificationTable.resourceId, row.resourceId),
    row.kind === null
      ? isNull(notificationTable.kind)
      : eq(notificationTable.kind, row.kind),
  );
}

async function resolveInboxIdentity(
  tx: InboxExecutor,
  userId: string,
  credential: NativeInboxCredential = {},
): Promise<ResolvedIdentity | null> {
  const { apiKey, impersonatedBy } = credential;
  return resolveIdentity(
    {
      userId,
      credential: apiKey
        ? apiKey.isMcp
          ? "mcp_key"
          : "api_key"
        : impersonatedBy
          ? "impersonation"
          : "session",
      ...(apiKey
        ? {
            apiKey: {
              enabled: apiKey.enabled,
              ownerUserId: apiKey.userId,
              capabilities: apiKeyCapabilitySubset(apiKey),
            },
          }
        : {}),
    },
    tx,
  );
}

export function nativeNotificationResourceRequests(
  rows: readonly PolicyCandidate[],
) {
  return rows.flatMap((row): NativeNotificationResourceRequest[] => {
    if (!row.resourceId || !row.kind) return [];
    if (
      row.resourceType === "work_item" ||
      row.resourceType === "comment" ||
      row.resourceType === "webhook"
    )
      return [
        {
          resourceType: row.resourceType,
          resourceId: row.resourceId,
          eventKind: row.kind,
        },
      ];
    if (
      row.resourceType === "project" &&
      row.kind === "budget.threshold_reached" &&
      row.scopeWorkspaceId &&
      row.scopeProjectId === row.resourceId &&
      row.budgetId
    )
      return [
        {
          resourceType: "project",
          resourceId: row.resourceId,
          eventKind: row.kind,
          workspaceId: row.scopeWorkspaceId,
          budgetId: row.budgetId,
        },
      ];
    return [];
  });
}

function canReadInstanceAlerts(identity: ResolvedIdentity | null) {
  return (
    identity?.side === "staff" &&
    can(identity, "instance:admin", "instance", {})
  );
}

async function readableNativeRows(
  tx: InboxExecutor,
  rows: readonly PolicyCandidate[],
  identity: ResolvedIdentity | null,
) {
  if (!identity) return [];
  const resourceRequests = nativeNotificationResourceRequests(rows);
  const resources = await findCurrentNotificationResources(
    tx,
    identity,
    resourceRequests,
  );
  // PR-2/PR-3: reach and read authority follow each resource project's ancestor chain.
  const ancestorsByProject = new Map<string, string[]>();
  // TM-4 / reach step 5 (owner-team reach), per resource project.
  const ownerTeamByProject = new Map<string, string | null>();
  for (const resource of resources.values()) {
    if (
      resource.projectId !== null &&
      !ancestorsByProject.has(resource.projectId)
    )
      ancestorsByProject.set(
        resource.projectId,
        await projectAncestryFor(
          tx,
          identity,
          resource.workspaceId,
          resource.projectId,
        ),
      );
    if (
      resource.projectId !== null &&
      !ownerTeamByProject.has(resource.projectId)
    )
      ownerTeamByProject.set(
        resource.projectId,
        await projectOwnerTeamFor(
          tx,
          identity,
          resource.workspaceId,
          resource.projectId,
        ),
      );
  }
  // TC-18: `budget.threshold_reached` rows point at a project. Reach and the two capabilities
  // the budget view itself needs are re-evaluated per page, so a manager who lost either since
  // the notice stops seeing it.
  const costTrackingByProject = new Map<string, boolean>();
  for (const request of resourceRequests) {
    if (request.resourceType !== "project" || !request.budgetId) continue;
    const resource = resources.get(
      notificationBudgetResourceKey(request.resourceId, request.budgetId),
    );
    if (!resource?.projectId) continue;
    const trackingKey = `${resource.workspaceId}\u0000${resource.projectId}`;
    // R7-06: the recipient resolver also requires cost tracking; a notice stops showing when
    // the feature has been switched off since.
    if (!costTrackingByProject.has(trackingKey))
      costTrackingByProject.set(
        trackingKey,
        await trackingFeatureEnabled(
          COST_TRACKING_FEATURE_KEY,
          resource.workspaceId,
          resource.projectId,
          tx,
        ),
      );
  }

  const workspaceRows = rows.filter(
    (row) =>
      row.resourceType === "workspace" &&
      (row.type === "workspace_created" || row.kind === "workspace.created") &&
      row.resourceId,
  );
  const workspaceIds = [
    ...new Set(
      workspaceRows
        .map((row) => row.resourceId)
        .filter((resourceId): resourceId is string => resourceId !== null),
    ),
  ];
  const currentWorkspaces = workspaceIds.length
    ? await tx
        .select({
          id: workspaceTable.id,
          organisationId: workspaceTable.organisationId,
        })
        .from(workspaceTable)
        .where(
          and(
            inArray(workspaceTable.id, workspaceIds),
            isNull(workspaceTable.deletedAt),
            currentWorkspaceReachPredicate(identity, workspaceTable.id, tx),
          ),
        )
    : [];
  const workspaceFacts = new Map(currentWorkspaces.map((row) => [row.id, row]));
  // IQ-12: `submission.replied` rows point at a submission, not a work item. Facts are loaded
  // once per page; the verdict is per row below.
  const submissionIds = [
    ...new Set(
      rows
        .filter((row) => row.resourceType === "submission" && row.resourceId)
        .map((row) => row.resourceId as string),
    ),
  ];
  const submissionFacts = new Map(
    (submissionIds.length
      ? await tx
          .select({
            id: submissionTable.id,
            requesterId: submissionTable.requesterId,
            workspaceId: requestTypeTable.workspaceId,
          })
          .from(submissionTable)
          .innerJoin(
            requestTypeTable,
            eq(requestTypeTable.id, submissionTable.requestTypeId),
          )
          .where(inArray(submissionTable.id, submissionIds))
      : []
    ).map((row) => [row.id, row]),
  );
  const apiKeyIds = rows
    .filter(
      (row) =>
        row.resourceType === "api_key" &&
        row.kind === "api_key.auto_disabled" &&
        row.resourceId !== null,
    )
    .map((row) => row.resourceId as string);
  const currentOwnedApiKeyIds = await findCurrentOwnedApiKeyAutoDisableIds(
    tx,
    identity,
    apiKeyIds,
  );
  const prerequisiteRows = rows.filter(
    (row) =>
      row.resourceType === "prerequisite" &&
      row.kind === "prerequisite.overdue" &&
      row.resourceId !== null &&
      row.personId === identity.personId,
  );
  const prerequisites = await findPrerequisiteContexts(
    tx,
    prerequisiteRows.map((row) => row.resourceId as string),
  );
  const readablePrerequisites = new Set<PolicyCandidate>();
  for (const row of prerequisiteRows) {
    const context = prerequisites.get(row.resourceId as string);
    if (
      context &&
      (await canReadPrerequisiteNotification(tx, identity, context))
    )
      readablePrerequisites.add(row);
  }
  return rows.filter((row) => {
    if (
      !identity ||
      row.userId !== identity.userId ||
      !row.resourceType ||
      !row.resourceId
    )
      return false;
    if (row.resourceType === "prerequisite")
      return readablePrerequisites.has(row);
    if (row.resourceType === "task") {
      return [
        "task_created",
        "task_status_changed",
        "task_assignee_changed",
        "time_entry_created",
        "task_mention",
        "task_comment",
        "due_date_reminder",
        "task_overdue",
      ].includes(row.type);
    }
    if (row.resourceType === "project") {
      if (
        row.kind !== "budget.threshold_reached" ||
        !row.budgetId ||
        !row.scopeWorkspaceId ||
        row.scopeProjectId !== row.resourceId
      )
        return false;
      const resource = resources.get(
        notificationBudgetResourceKey(row.resourceId, row.budgetId),
      );
      if (
        !resource?.projectId ||
        resource.projectId !== row.resourceId ||
        resource.workspaceId !== row.scopeWorkspaceId
      )
        return false;
      const trackingKey = `${resource.workspaceId}\u0000${resource.projectId}`;
      return Boolean(
        costTrackingByProject.get(trackingKey) &&
          row.personId === identity.personId &&
          can(identity, "budget:read", "project", {
            projectId: resource.projectId,
            workspaceId: resource.workspaceId,
            ancestorProjectIds: ancestorsByProject.get(resource.projectId),
          }) &&
          can(identity, "time_entry:manage_rates", "workspace", {
            workspaceId: resource.workspaceId,
          }),
      );
    }
    if (row.resourceType === "approval") {
      return (
        row.personId === identity.personId &&
        [
          "approval.requested",
          "approval.decided",
          "approval.expiring",
          "approval.expired",
          "approval.withdrawn",
        ].includes(row.kind ?? "")
      );
    }
    if (row.resourceType === "pending_action") {
      return (
        row.personId === identity.personId &&
        ["pending_action.requested", "pending_action.executed"].includes(
          row.kind ?? "",
        )
      );
    }
    if (row.resourceType === "workspace") {
      const workspace = workspaceFacts.get(row.resourceId);
      const reachable =
        workspace &&
        (identity.reach.kind === "all" ||
          (identity.reach.kind === "organisation" &&
            identity.reach.ids.includes(workspace.organisationId)) ||
          (identity.reach.kind === "membership_with_workspaces" &&
            identity.reach.workspaceIds.includes(workspace.id)) ||
          identity.memberships.some(
            (membership) =>
              membership.scope === "workspace" &&
              membership.scopeId === workspace.id,
          ) ||
          identity.authority.some(
            (grant) =>
              grant.scope === "workspace" && grant.scopeId === workspace.id,
          ));
      return (
        (row.type === "workspace_created" ||
          row.kind === "workspace.created") &&
        Boolean(
          workspace &&
            reachable &&
            can(identity, "workspace:read", "workspace", {
              workspaceId: workspace.id,
            }),
        )
      );
    }
    if (row.resourceType === "instance") {
      return (
        row.resourceId === "singleton" &&
        canReadInstanceAlerts(identity) &&
        (row.type === "audit_write_failed" ||
          row.type === "operator_anomaly" ||
          (row.type === "security_alert" &&
            (row.eventKind === "instance_admin_granted" ||
              row.eventKind === "mcp_oauth_refresh_reuse")))
      );
    }
    if (row.resourceType === "person") {
      return (
        row.type === "security_alert" &&
        (row.eventKind === "mfa_reset" ||
          row.eventKind === "mcp_oauth_refresh_reuse") &&
        row.resourceId === identity.personId &&
        row.personId === identity.personId
      );
    }
    if (row.resourceType === "api_key") {
      return (
        identity.side === "staff" &&
        row.personId === identity.personId &&
        row.kind === "api_key.auto_disabled" &&
        currentOwnedApiKeyIds.has(row.resourceId)
      );
    }
    if (row.resourceType === "submission") {
      // IQ-12 / IQ-15 / NO-21: see `canReadSubmissionNotification`.
      const submission = submissionFacts.get(row.resourceId);
      return Boolean(
        submission && canReadSubmissionNotification(identity, row, submission),
      );
    }
    if (
      row.resourceType !== "work_item" &&
      row.resourceType !== "comment" &&
      row.resourceType !== "webhook"
    )
      return false;
    const candidate: NativeInboxCandidate = {
      userId: row.userId,
      personId: row.personId,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      kind: row.kind,
    };
    const resource =
      row.resourceType && row.resourceId
        ? resources.get(
            nativeInboxResourceKey(row.resourceType, row.resourceId),
          )
        : undefined;
    return canReadNativeInboxCandidate(
      identity,
      candidate,
      resource,
      resource?.projectId
        ? ancestorsByProject.get(resource.projectId)
        : undefined,
      resource?.projectId
        ? (ownerTeamByProject.get(resource.projectId) ?? null)
        : null,
    );
  });
}

/**
 * The customer candidate filter: own requests and approvals, plus prerequisite rows, whose
 * whole read rule is `canReadPrerequisiteNotification`. `undefined` for staff.
 */
function customerRowPredicate(
  identity: ResolvedIdentity,
  executor: InboxExecutor,
) {
  const owned = customerOwnedRequestNotificationPredicate(
    identity,
    notificationTable.resourceType,
    notificationTable.resourceId,
    executor,
  );
  return owned && or(eq(notificationTable.resourceType, "prerequisite"), owned);
}

async function selectCandidatePage(
  tx: InboxExecutor,
  userId: string,
  identity: ResolvedIdentity,
  cursor: Cursor | undefined,
  credentialCanReadTask?: boolean,
  excludeInstanceAdminRows = false,
  filter: NotificationInboxFilter = "all",
) {
  const selfScoped = and(
    eq(notificationTable.userId, userId),
    notCleared(),
    registeredNotificationResource(),
    approvalNotificationReadable(userId, tx),
    taskNotificationReadable(userId, tx, credentialCanReadTask),
    customerRowPredicate(identity, tx),
  );
  const visibleToUser = excludeInstanceAdminRows
    ? and(
        selfScoped,
        ne(notificationTable.resourceType, "instance"),
        ne(notificationTable.type, "audit_write_failed"),
        ne(notificationTable.type, "operator_anomaly"),
      )
    : selfScoped;
  const cursorFilter = cursorPredicate(cursor);
  const filterPredicate = notificationFilterPredicate(filter);
  const where = and(visibleToUser, cursorFilter, filterPredicate);
  return tx
    .select({
      notification: {
        id: notificationTable.id,
        userId: notificationTable.userId,
        personId: notificationTable.personId,
        type: notificationTable.type,
        isRead: notificationTable.isRead,
        resourceId: notificationTable.resourceId,
        resourceType: notificationTable.resourceType,
        eventId: notificationTable.eventId,
        kind: notificationTable.kind,
        eventKind: sql<string | null>`${notificationTable.eventData}->>'kind'`,
        scopeWorkspaceId: sql<
          string | null
        >`${outboxTable.payload}->'scope'->>'workspaceId'`,
        scopeProjectId: sql<
          string | null
        >`${outboxTable.payload}->'scope'->>'projectId'`,
        budgetId: sql<
          string | null
        >`${outboxTable.payload}->'payload'->>'budgetId'`,
        readAt: notificationTable.readAt,
        createdAt: notificationTable.createdAt,
        updatedAt: notificationTable.updatedAt,
      },
      projectId: projectTable.id,
      workspaceId: workspaceTable.id,
    })
    .from(notificationTable)
    .leftJoin(outboxTable, eq(notificationTable.eventId, outboxTable.eventId))
    .leftJoin(
      taskTable,
      and(
        eq(notificationTable.resourceId, taskTable.id),
        eq(notificationTable.resourceType, "task"),
      ),
    )
    .leftJoin(projectTable, eq(taskTable.projectId, projectTable.id))
    .leftJoin(
      webhookTable,
      and(
        eq(notificationTable.resourceId, webhookTable.id),
        eq(notificationTable.resourceType, "webhook"),
      ),
    )
    .leftJoin(
      workspaceTable,
      or(
        eq(projectTable.workspaceId, workspaceTable.id),
        and(
          eq(notificationTable.resourceType, "webhook"),
          eq(webhookTable.workspaceId, workspaceTable.id),
        ),
      ),
    )
    .where(where)
    .orderBy(desc(createdAtMs), desc(notificationTable.id))
    .limit(CANDIDATE_PAGE_SIZE);
}

function currentOwnerPredicate(
  row: NotificationCandidate,
  identity: ResolvedIdentity,
  executor: InboxExecutor,
  credentialCanReadTask = true,
) {
  if (row.resourceType === "prerequisite") {
    // SQL mirror of `canReadPrerequisiteNotification`; capability and portal flag stay in JS.
    return and(
      eq(notificationTable.personId, identity.personId),
      eq(notificationTable.kind, "prerequisite.overdue"),
      exists(
        executor
          .select({ one: sql`1` })
          .from(prerequisiteTable)
          .innerJoin(
            projectTable,
            eq(projectTable.id, prerequisiteTable.projectId),
          )
          .where(
            and(
              eq(prerequisiteTable.id, notificationTable.resourceId),
              isNull(projectTable.deletedAt),
              isNull(projectTable.archivedAt),
              eq(prerequisiteTable.isBlocking, true),
              identity.side === "customer"
                ? inArray(prerequisiteTable.ownerSide, ["customer", "both"])
                : undefined,
              currentProjectReachPredicate(
                identity,
                projectTable.id,
                projectTable.workspaceId,
                projectTable.organisationId,
                executor,
              ),
            ),
          ),
      ),
    );
  }
  if (row.resourceType === "task") {
    return exists(
      executor
        .select({ one: sql`1` })
        .from(taskTable)
        .innerJoin(projectTable, eq(projectTable.id, taskTable.projectId))
        .innerJoin(
          workspaceTable,
          eq(workspaceTable.id, projectTable.workspaceId),
        )
        .where(
          and(
            eq(taskTable.id, notificationTable.resourceId),
            isNull(projectTable.deletedAt),
            isNull(workspaceTable.deletedAt),
            reachableTaskNotificationPredicate(
              identity.userId,
              credentialCanReadTask,
              executor,
            ),
          ),
        ),
    );
  }
  if (row.resourceType === "approval")
    return approvalNotificationReadable(row.userId, executor);
  if (row.resourceType === "pending_action") {
    return and(
      eq(notificationTable.personId, identity.personId),
      inArray(notificationTable.kind, [
        "pending_action.requested",
        "pending_action.executed",
      ]),
    );
  }
  if (row.resourceType === "project") {
    // SQL mirror of the `project` branch in `readableNativeRows`; the capability half stays in JS.
    return and(
      eq(notificationTable.personId, identity.personId),
      eq(notificationTable.kind, "budget.threshold_reached"),
      exists(
        executor
          .select({ one: sql`1` })
          .from(projectTable)
          .where(
            and(
              eq(projectTable.id, notificationTable.resourceId),
              isNull(projectTable.deletedAt),
              currentProjectReachPredicate(
                identity,
                projectTable.id,
                projectTable.workspaceId,
                projectTable.organisationId,
                executor,
              ),
            ),
          ),
      ),
    );
  }
  if (row.resourceType === "workspace") {
    return exists(
      executor
        .select({ one: sql`1` })
        .from(workspaceTable)
        .where(
          and(
            eq(workspaceTable.id, notificationTable.resourceId),
            isNull(workspaceTable.deletedAt),
            currentWorkspaceReachPredicate(
              identity,
              workspaceTable.id,
              executor,
            ),
            or(
              eq(notificationTable.type, "workspace_created"),
              eq(notificationTable.kind, "workspace.created"),
            ),
          ),
        ),
    );
  }
  if (row.resourceType === "webhook") {
    return and(
      eq(notificationTable.personId, identity.personId),
      eq(notificationTable.kind, "webhook.auto_disabled"),
      exists(
        executor
          .select({ one: sql`1` })
          .from(webhookTable)
          .innerJoin(
            workspaceTable,
            eq(workspaceTable.id, webhookTable.workspaceId),
          )
          .where(
            and(
              eq(webhookTable.id, notificationTable.resourceId),
              isNull(workspaceTable.deletedAt),
              currentWorkspaceReachPredicate(
                identity,
                workspaceTable.id,
                executor,
              ),
            ),
          ),
      ),
    );
  }
  if (row.resourceType === "api_key") {
    return and(
      eq(notificationTable.personId, identity.personId),
      eq(notificationTable.kind, "api_key.auto_disabled"),
      exists(
        executor
          .select({ one: sql`1` })
          .from(apikeyTable)
          .innerJoin(
            apiKeyExtensionTable,
            eq(apiKeyExtensionTable.apikeyId, apikeyTable.id),
          )
          .innerJoin(
            personTable,
            eq(personTable.id, apiKeyExtensionTable.personId),
          )
          .where(
            and(
              eq(apikeyTable.id, notificationTable.resourceId),
              eq(apikeyTable.userId, identity.userId),
              eq(apikeyTable.referenceId, identity.userId),
              eq(apiKeyExtensionTable.personId, identity.personId),
              isNull(apiKeyExtensionTable.workspaceId),
              eq(apiKeyExtensionTable.isMcp, true),
              eq(personTable.id, identity.personId),
              eq(personTable.userId, identity.userId),
              eq(personTable.side, "staff"),
              eq(personTable.active, true),
            ),
          ),
      ),
    );
  }
  if (row.resourceType === "person") {
    return exists(
      executor
        .select({ one: sql`1` })
        .from(personTable)
        .where(
          and(
            eq(personTable.id, notificationTable.resourceId),
            eq(personTable.id, notificationTable.personId),
            eq(personTable.userId, identity.userId),
            eq(notificationTable.userId, identity.userId),
          ),
        ),
    );
  }
  if (row.resourceType === "submission") {
    // SQL mirror of `canReadSubmissionNotification`; the capability half stays in the JS filter.
    return and(
      eq(notificationTable.personId, identity.personId),
      inArray(notificationTable.kind, [...SUBMISSION_NOTIFICATION_KINDS]),
      customerOwnedRequestNotificationPredicate(
        identity,
        notificationTable.resourceType,
        notificationTable.resourceId,
        executor,
      ),
      exists(
        executor
          .select({ one: sql`1` })
          .from(submissionTable)
          .innerJoin(
            requestTypeTable,
            eq(requestTypeTable.id, submissionTable.requestTypeId),
          )
          .where(
            and(
              eq(submissionTable.id, notificationTable.resourceId),
              identity.side === "customer"
                ? eq(submissionTable.requesterId, identity.personId)
                : and(
                    eq(notificationTable.kind, "submission.replied"),
                    currentWorkspaceReachPredicate(
                      identity,
                      requestTypeTable.workspaceId,
                      executor,
                    ),
                  ),
            ),
          ),
      ),
    );
  }
  if (row.resourceType === "work_item") {
    return and(
      customerOwnedRequestNotificationPredicate(
        identity,
        notificationTable.resourceType,
        notificationTable.resourceId,
        executor,
      ),
      exists(
        executor
          .select({ one: sql`1` })
          .from(workItemTable)
          .innerJoin(projectTable, eq(projectTable.id, workItemTable.projectId))
          .innerJoin(
            workspaceTable,
            eq(workspaceTable.id, projectTable.workspaceId),
          )
          .where(
            and(
              eq(workItemTable.id, notificationTable.resourceId),
              isNull(workItemTable.deletedAt),
              isNull(workItemTable.archivedAt),
              isNull(projectTable.deletedAt),
              isNull(workspaceTable.deletedAt),
              currentProjectReachPredicate(
                identity,
                projectTable.id,
                projectTable.workspaceId,
                projectTable.organisationId,
                executor,
              ),
            ),
          ),
      ),
    );
  }
  if (row.resourceType === "comment") {
    return and(
      customerOwnedRequestNotificationPredicate(
        identity,
        notificationTable.resourceType,
        notificationTable.resourceId,
        executor,
      ),
      exists(
        executor
          .select({ one: sql`1` })
          .from(commentTable)
          .innerJoin(
            workItemTable,
            eq(workItemTable.id, commentTable.workItemId),
          )
          .innerJoin(projectTable, eq(projectTable.id, workItemTable.projectId))
          .innerJoin(
            workspaceTable,
            eq(workspaceTable.id, projectTable.workspaceId),
          )
          .where(
            and(
              eq(commentTable.id, notificationTable.resourceId),
              isNull(workItemTable.deletedAt),
              isNull(workItemTable.archivedAt),
              isNull(projectTable.deletedAt),
              isNull(workspaceTable.deletedAt),
              currentProjectReachPredicate(
                identity,
                projectTable.id,
                projectTable.workspaceId,
                projectTable.organisationId,
                executor,
              ),
            ),
          ),
      ),
    );
  }
  return and(
    eq(notificationTable.resourceId, "singleton"),
    currentInstanceAdminPredicate(identity, executor),
  );
}

function currentOwnerRowsGuard(
  rows: readonly NotificationCandidate[],
  identity: ResolvedIdentity,
  executor: InboxExecutor,
  credentialCanReadTask = true,
) {
  // Each owner predicate reads `notification.*` and depends only on the resource type, so the
  // rows of one type share it. One predicate per row made planning take most of a second and
  // could pass PostgreSQL's 65,535 bind-parameter limit on a large page.
  const rowByType = new Map(rows.map((row) => [row.resourceType, row]));
  const clauses = [...rowByType].map(([resourceType, representative]) =>
    and(
      or(
        ...rows
          .filter((row) => row.resourceType === resourceType)
          .map(bindSameRow),
      ),
      currentOwnerPredicate(
        representative,
        identity,
        executor,
        credentialCanReadTask,
      ),
    ),
  );
  return or(...clauses);
}

async function fetchAllowedRows(
  tx: InboxExecutor,
  rows: readonly NotificationCandidate[],
  identity: ResolvedIdentity,
  credentialCanReadTask = true,
) {
  if (rows.length === 0) return [];
  return tx
    .select({
      notification: notificationTable,
      projectId: sql<
        string | null
      >`COALESCE(${projectTable.id}, ${workItemTable.projectId})`,
      workspaceId: sql<
        string | null
      >`COALESCE(${workspaceTable.id}, ${workItemTable.workspaceId}, ${requestTypeTable.workspaceId})`,
    })
    .from(notificationTable)
    .leftJoin(
      taskTable,
      and(
        eq(notificationTable.resourceId, taskTable.id),
        eq(notificationTable.resourceType, "task"),
      ),
    )
    .leftJoin(projectTable, eq(taskTable.projectId, projectTable.id))
    .leftJoin(
      commentTable,
      and(
        eq(notificationTable.resourceId, commentTable.id),
        eq(notificationTable.resourceType, "comment"),
      ),
    )
    .leftJoin(
      workItemTable,
      or(
        and(
          eq(notificationTable.resourceType, "work_item"),
          eq(notificationTable.resourceId, workItemTable.id),
        ),
        and(
          eq(notificationTable.resourceType, "comment"),
          eq(commentTable.workItemId, workItemTable.id),
        ),
      ),
    )
    .leftJoin(
      submissionTable,
      and(
        eq(notificationTable.resourceType, "submission"),
        eq(notificationTable.resourceId, submissionTable.id),
      ),
    )
    .leftJoin(
      requestTypeTable,
      eq(submissionTable.requestTypeId, requestTypeTable.id),
    )
    .leftJoin(
      webhookTable,
      and(
        eq(notificationTable.resourceId, webhookTable.id),
        eq(notificationTable.resourceType, "webhook"),
      ),
    )
    .leftJoin(
      workspaceTable,
      or(
        eq(projectTable.workspaceId, workspaceTable.id),
        and(
          eq(notificationTable.resourceType, "webhook"),
          eq(webhookTable.workspaceId, workspaceTable.id),
        ),
        eq(workItemTable.workspaceId, workspaceTable.id),
        eq(requestTypeTable.workspaceId, workspaceTable.id),
      ),
    )
    .where(currentOwnerRowsGuard(rows, identity, tx, credentialCanReadTask))
    .orderBy(desc(createdAtMs), desc(notificationTable.id));
}

async function bulkMutation(
  userId: string,
  mode: "read" | "delete",
  filter: NotificationInboxFilter = "all",
  kinds?: ReadonlySet<string>,
) {
  await inboxTransaction(async (tx) => {
    const identity = await resolveInboxIdentity(tx, userId);
    if (!identity) return;
    const excludeInstanceAlerts = !canReadInstanceAlerts(identity);
    let cursor: Cursor | undefined;
    while (true) {
      const page = await selectCandidatePage(
        tx,
        userId,
        identity,
        cursor,
        undefined,
        excludeInstanceAlerts,
        filter,
      );
      if (page.length === 0) break;
      const rows = page.map(({ notification }) => notification);
      const readable = await readableNativeRows(tx, rows, identity);
      const allowed = kinds
        ? readable.filter((row) => kinds.has(row.kind ?? ""))
        : readable;
      if (allowed.length > 0) {
        const rowGuard = currentOwnerRowsGuard(allowed, identity, tx);
        if (mode === "read") {
          await tx
            .update(notificationTable)
            .set({ isRead: true, readAt: readAtOnRead() })
            .where(and(eq(notificationTable.userId, userId), rowGuard));
        } else {
          // Unsent mail is rendered from this row, so a row that still has some is hidden from
          // the inbox instead of deleted; retention removes it once the mail is finished.
          const mailUnsent = sql`EXISTS (
            SELECT 1 FROM notification_delivery d
             WHERE d.event_id = ${notificationTable.eventId}
               AND d.recipient_person_id = ${notificationTable.personId}
               AND d.state = 'pending'
          )`;
          const owned = and(eq(notificationTable.userId, userId), rowGuard);
          await tx
            .update(notificationTable)
            .set({
              isRead: true,
              readAt: readAtOnRead(),
              eventData: sql`COALESCE(${notificationTable.eventData}, '{}'::jsonb) || jsonb_build_object(${INBOX_CLEARED_KEY}::text, clock_timestamp())`,
            })
            .where(and(owned, mailUnsent));
          await tx
            .delete(notificationTable)
            .where(and(owned, sql`NOT ${mailUnsent}`));
        }
      }
      const last = rows.at(-1);
      if (!last) break;
      cursor = { createdAt: last.createdAt, id: last.id };
      if (page.length < CANDIDATE_PAGE_SIZE) break;
    }
  });
}

export async function deleteReadableNotifications(
  userId: string,
  filter: "all" | "read" = "all",
) {
  await bulkMutation(userId, "delete", filter);
}

export async function markReadableNotificationsRead(
  userId: string,
  kinds?: ReadonlySet<string>,
) {
  await bulkMutation(userId, "read", "all", kinds);
}

/** The caller's own notification type, or `undefined` (used to hide admin-only alerts). */
export async function findOwnNotificationType(id: string, userId: string) {
  const [existing] = await db
    .select({ type: notificationTable.type })
    .from(notificationTable)
    .where(
      and(eq(notificationTable.id, id), eq(notificationTable.userId, userId)),
    )
    .limit(1);
  return existing;
}

/**
 * `read_at` is a `timestamp without time zone` holding a UTC wall clock (the NO-17 retention
 * cutoff compares against it), so it is stamped from the database clock in that convention and
 * an already-read row keeps its original read time.
 */
function readAtOnRead() {
  return sql`COALESCE(${notificationTable.readAt}, clock_timestamp() AT TIME ZONE 'UTC')`;
}

/** NO-15: mark one read (stamping `read_at`) or unread again (clearing it). */
export async function markOwnReadableNotificationRead(
  id: string,
  userId: string,
  mode: "read" | "unread" = "read",
): Promise<MaterializedNotificationRow | undefined> {
  return inboxTransaction(async (tx) => {
    const identity = await resolveInboxIdentity(tx, userId);
    if (!identity) return undefined;
    const [row] = await tx
      .select({
        notification: {
          id: notificationTable.id,
          userId: notificationTable.userId,
          personId: notificationTable.personId,
          type: notificationTable.type,
          isRead: notificationTable.isRead,
          resourceId: notificationTable.resourceId,
          resourceType: notificationTable.resourceType,
          eventId: notificationTable.eventId,
          kind: notificationTable.kind,
          readAt: notificationTable.readAt,
          eventKind: sql<
            string | null
          >`${notificationTable.eventData}->>'kind'`,
          scopeWorkspaceId: sql<
            string | null
          >`${outboxTable.payload}->'scope'->>'workspaceId'`,
          scopeProjectId: sql<
            string | null
          >`${outboxTable.payload}->'scope'->>'projectId'`,
          budgetId: sql<
            string | null
          >`${outboxTable.payload}->'payload'->>'budgetId'`,
          createdAt: notificationTable.createdAt,
          updatedAt: notificationTable.updatedAt,
        },
      })
      .from(notificationTable)
      .leftJoin(outboxTable, eq(notificationTable.eventId, outboxTable.eventId))
      .where(
        and(
          eq(notificationTable.id, id),
          notCleared(),
          eq(notificationTable.userId, userId),
          registeredNotificationResource(),
          approvalNotificationReadable(userId, tx),
          taskNotificationReadable(userId, tx),
          customerRowPredicate(identity, tx),
        ),
      )
      .limit(1);
    if (!row) return undefined;
    const locale = await recipientLocale(tx, userId);
    const allowed = await readableNativeRows(tx, [row.notification], identity);
    if (allowed.length === 0) return undefined;
    const [content] = await fetchAllowedRows(tx, allowed, identity);
    if (!content) return undefined;
    const notification = content.notification;
    const [updated] = await tx
      .update(notificationTable)
      .set(
        mode === "read"
          ? { isRead: true, readAt: readAtOnRead() }
          : { isRead: false, readAt: null },
      )
      .where(
        and(
          bindSameRow(notification),
          currentOwnerPredicate(notification, identity, tx),
          registeredNotificationResource(),
          approvalNotificationReadable(userId, tx),
          taskNotificationReadable(userId, tx),
          customerRowPredicate(identity, tx),
        ),
      )
      .returning();
    return updated
      ? materializeForCurrentRecipient(
          tx,
          updated,
          identity,
          content.workspaceId,
          locale,
        )
      : undefined;
  });
}

/** The newest 50 visible inbox rows; native work-item/comment rows are authorized in
 * keyset pages before the response limit is applied. */
export async function listVisibleNotificationRows(params: {
  userId: string;
  credentialCanReadTask: boolean;
  credential?: NativeInboxCredential;
}): Promise<
  Array<{
    notification: MaterializedNotificationRow;
    projectId: string | null;
    workspaceId: string | null;
  }>
> {
  const { userId, credentialCanReadTask, credential = {} } = params;
  return inboxTransaction(async (tx) => {
    const identity = await resolveInboxIdentity(tx, userId, credential);
    if (!identity) return [];
    const locale = await recipientLocale(tx, userId);
    const includeInstanceAlerts = canReadInstanceAlerts(identity);
    const results: Array<{
      notification: MaterializedNotificationRow;
      projectId: string | null;
      workspaceId: string | null;
    }> = [];
    let cursor: Cursor | undefined;
    while (results.length < 50) {
      const page = await selectCandidatePage(
        tx,
        userId,
        identity,
        cursor,
        credentialCanReadTask,
        !includeInstanceAlerts,
      );
      const candidates = page.map(({ notification }) => notification);
      const allowed = await readableNativeRows(tx, candidates, identity);
      const contentRows = await fetchAllowedRows(
        tx,
        allowed,
        identity,
        credentialCanReadTask,
      );
      for (const item of contentRows) {
        results.push({
          ...item,
          notification: await materializeForCurrentRecipient(
            tx,
            item.notification,
            identity,
            item.workspaceId,
            locale,
          ),
        });
        if (results.length === 50) break;
      }
      const last = page.at(-1)?.notification;
      if (!last || page.length < CANDIDATE_PAGE_SIZE) break;
      cursor = { createdAt: last.createdAt, id: last.id };
    }
    return results;
  });
}

/**
 * NO-12/13: a server-filtered inbox page and a reach-scoped unread total. The count deliberately
 * uses the same candidate/native checks as the list but never fetches notification content.
 */
/**
 * An extra, caller-specific admission applied to both the page and the unread total, so the
 * two never disagree (the portal inbox passes the per-workspace `feature.customer_portal`).
 * Returns the admitted notification ids. It runs inside the read's transaction, so it must query
 * through `tx` and never through the shared pool.
 */
export type NotificationInboxAdmission = (
  rows: ReadonlyArray<{
    notification: Pick<
      NotificationRow,
      "id" | "kind" | "resourceType" | "resourceId"
    >;
  }>,
  tx: InboxExecutor,
  phase: "count" | "page",
) => Promise<ReadonlySet<string>>;

export async function listVisibleNotificationInbox(params: {
  userId: string;
  credentialCanReadTask: boolean;
  credential?: NativeInboxCredential;
  filter: NotificationInboxFilter;
  limit: number;
  cursor?: Cursor;
  admit?: NotificationInboxAdmission;
}): Promise<{
  rows: Array<{
    notification: MaterializedNotificationRow;
    projectId: string | null;
    workspaceId: string | null;
  }>;
  unreadCount: number;
  nextCursor: string | null;
}> {
  const {
    userId,
    credentialCanReadTask,
    credential = {},
    filter,
    limit,
    cursor: requestedCursor,
    admit,
  } = params;
  const read = async (tx: InboxExecutor) => {
    const identity = await resolveInboxIdentity(tx, userId, credential);
    if (!identity) return { rows: [], unreadCount: 0, nextCursor: null };
    const locale = await recipientLocale(tx, userId);
    const excludeInstanceAlerts = !canReadInstanceAlerts(identity);

    let unreadCount = 0;
    let countCursor: Cursor | undefined;
    while (true) {
      const page = await selectCandidatePage(
        tx,
        userId,
        identity,
        countCursor,
        credentialCanReadTask,
        excludeInstanceAlerts,
        "unread",
      );
      const candidates = page.map(({ notification }) => notification);
      const readable = await readableNativeRows(tx, candidates, identity);
      if (admit) {
        const admitted = await admit(
          readable.map((notification) => ({ notification })),
          tx,
          "count",
        );
        unreadCount += readable.filter((row) => admitted.has(row.id)).length;
      } else unreadCount += readable.length;
      const last = page.at(-1)?.notification;
      if (!last || page.length < CANDIDATE_PAGE_SIZE) break;
      countCursor = { createdAt: last.createdAt, id: last.id };
    }

    const rows: Array<{
      notification: MaterializedNotificationRow;
      projectId: string | null;
      workspaceId: string | null;
    }> = [];
    let pageCursor = requestedCursor;
    let hasMore = false;
    while (true) {
      const page = await selectCandidatePage(
        tx,
        userId,
        identity,
        pageCursor,
        credentialCanReadTask,
        excludeInstanceAlerts,
        filter,
      );
      const candidates = page.map(({ notification }) => notification);
      const allowed = await readableNativeRows(tx, candidates, identity);
      const fetched = await fetchAllowedRows(
        tx,
        allowed,
        identity,
        credentialCanReadTask,
      );
      const admitted = admit ? await admit(fetched, tx, "page") : null;
      const contentRows = admitted
        ? fetched.filter((item) => admitted.has(item.notification.id))
        : fetched;
      for (const item of contentRows) {
        if (rows.length === limit) {
          hasMore = true;
          break;
        }
        rows.push({
          ...item,
          notification: await materializeForCurrentRecipient(
            tx,
            item.notification,
            identity,
            item.workspaceId,
            locale,
          ),
        });
      }
      if (hasMore) break;
      const last = page.at(-1)?.notification;
      if (!last || page.length < CANDIDATE_PAGE_SIZE) break;
      pageCursor = { createdAt: last.createdAt, id: last.id };
    }

    const lastReturned = rows.at(-1)?.notification;
    return {
      rows,
      unreadCount,
      nextCursor:
        hasMore && lastReturned
          ? encodeNotificationInboxCursor({
              createdAt: lastReturned.createdAt,
              id: lastReturned.id,
            })
          : null,
    };
  };
  return admit
    ? withAdmissionSlot(() => inboxTransaction(read))
    : inboxTransaction(read);
}

export async function findNotificationPreferenceRow(
  userId: string,
  executor: Executor = db,
) {
  const [preference] = await executor
    .select()
    .from(userNotificationPreferenceTable)
    .where(eq(userNotificationPreferenceTable.userId, userId))
    .limit(1);
  return preference;
}

export async function insertNotificationRow(
  values: typeof notificationTable.$inferInsert,
  executor: Executor = db,
): Promise<MaterializedNotificationRow | undefined> {
  const [notification] = await executor
    .insert(notificationTable)
    .values(values)
    .returning();
  return notification ? materializeNotification(notification) : undefined;
}

/** The project's workspace id, or `undefined`. */
export async function findProjectWorkspaceId(
  projectId: string,
  executor: Executor = db,
) {
  const [project] = await executor
    .select({ workspaceId: projectTable.workspaceId })
    .from(projectTable)
    .where(eq(projectTable.id, projectId))
    .limit(1);
  return project;
}

/** Per notification id: what a staff row needs to link and word an overdue prerequisite. */
export async function resolvePrerequisiteEventData(
  rows: readonly MaterializedNotificationRow[],
) {
  const ids = rows.flatMap((row) =>
    row.resourceType === "prerequisite" && row.resourceId
      ? [row.resourceId]
      : [],
  );
  const found = await findPrerequisiteProjects(ids);
  const byId = new Map(
    found.map(({ id, key, title }) => [
      id,
      { projectKey: key, prerequisiteTitle: title },
    ]),
  );
  return new Map(
    rows.flatMap((row) => {
      const data =
        row.resourceType === "prerequisite" && row.resourceId
          ? byId.get(row.resourceId)
          : undefined;
      return data ? [[row.id, data] as const] : [];
    }),
  );
}

/** The task's project id, or `undefined`. */
export async function findTaskProjectId(
  taskId: string,
  executor: Executor = db,
) {
  const [task] = await executor
    .select({ projectId: taskTable.projectId })
    .from(taskTable)
    .where(eq(taskTable.id, taskId))
    .limit(1);
  return task;
}

/** Workspace and candidate projects of portal submissions, to scope their notifications. */
export async function findPortalSubmissionScopes(
  submissionIds: string[],
  executor: Executor = db,
) {
  return await executor
    .select({
      id: submissionTable.id,
      workspaceId: requestTypeTable.workspaceId,
      itemProjectId: workItemTable.projectId,
      submissionProjectId: submissionTable.projectId,
      versionDefaultProjectId: requestTypeVersionTable.defaultProjectId,
      typeDefaultProjectId: requestTypeTable.defaultProjectId,
    })
    .from(submissionTable)
    .innerJoin(
      requestTypeTable,
      eq(requestTypeTable.id, submissionTable.requestTypeId),
    )
    .innerJoin(
      requestTypeVersionTable,
      eq(requestTypeVersionTable.id, submissionTable.requestTypeVersionId),
    )
    .leftJoin(workItemTable, eq(workItemTable.id, submissionTable.workItemId))
    .where(inArray(submissionTable.id, submissionIds));
}
