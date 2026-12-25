import { HTTPException } from "hono/http-exception";
import { portalForHost } from "../auth";
import type { Executor } from "../database/executor";
import {
  type CustomerPortalScope,
  customerPortalScope,
} from "../feature-flag/enforce";
import {
  apiRouter,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import { resolveIdentity } from "../permissions/resolve-identity";
import { requireSessionOnly } from "../utils/require-session-only";
import {
  decodeNotificationInboxCursor,
  listVisibleNotificationInbox,
  markOwnReadableNotificationRead,
  markReadableNotificationsRead,
  type NotificationInboxAdmission,
} from "./inbox.repository";
import {
  admitPortalNotifications,
  type PortalNotificationTarget,
  resolvePortalNotificationTargets,
} from "./portal-inbox-repository";

const customerFilterSchema = z.enum(["all", "unread", "mentions"]);
const customerEventSchema = z.enum([
  "work_item.commented",
  "work_item.mentioned",
  "work_item.transitioned",
  "submission.replied",
  "submission.accepted",
  "submission.declined",
  // AP-21 / AP-13 (`P2R1-04`): a customer approver's approval events.
  "approval.requested",
  "approval.expiring",
  "approval.withdrawn",
]);
/** The kinds published v1 declares. A new kind goes to v2 only: v1's enum is closed. */
const v1Kinds: ReadonlySet<string> = new Set(customerEventSchema.options);
const v2Kinds: ReadonlySet<string> = new Set([
  ...v1Kinds,
  "prerequisite.overdue",
]);

const portalNotificationSchema = z.object({
  id: z.string(),
  kind: customerEventSchema,
  isRead: z.boolean(),
  createdAt: z.string().datetime(),
  /**
   * What the row opens: `submission` (`/submissions/{ref}`), `request` (a request staff raised
   * for the customer, `/requests/{ref}`) or `approval` (the portal Approvals screen).
   */
  targetKind: z.enum(["submission", "request", "approval"]),
  /** Null for an approval event, which opens the portal Approvals screen. */
  requestRef: z.string().nullable(),
  commentId: z.string().nullable(),
});

const inboxResponseSchema = z.object({
  data: z.array(portalNotificationSchema),
  unreadCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
});
/** v2 keeps `kind` and `targetKind` open, so a new portal event is an additive change. */
const inboxV2ResponseSchema = inboxResponseSchema.extend({
  data: z.array(
    portalNotificationSchema.extend({
      kind: z.string(),
      /**
       * The v1 targets, plus `project`: the project's Documents tab, which lists
       * prerequisites; `requestRef` is its key.
       */
      targetKind: z.string(),
    }),
  ),
});
const mutationResponseSchema = z.object({ success: z.boolean() });
const inboxQuerySchema = z.object({
  filter: customerFilterSchema.default("all"),
  limit: z.coerce.number().int().min(1).max(50).default(25),
  cursor: z.string().max(256).optional(),
});
const notificationParamSchema = z.object({ id: z.string().min(1).max(128) });

async function requireCustomerSession(c: {
  req: { header(name: string): string | undefined };
  get(key: "userId"): string;
  get(key: "session"): unknown;
  get(key: "apiKey"): unknown;
}) {
  const session = c.get("session") as { portal?: unknown } | null;
  const userId = c.get("userId");
  if (
    !userId ||
    c.get("apiKey") ||
    portalForHost(c.req.header("host")) !== "customer" ||
    session?.portal !== "customer"
  )
    throw new HTTPException(404, { message: "Not found" });

  const identity = await resolveIdentity({ userId, credential: "session" });
  if (identity?.side !== "customer")
    throw new HTTPException(404, { message: "Not found" });
  return identity;
}

/** RFC 9745 date: v1 was deprecated on 2026-12-26. */
const DEPRECATED_AT = "@1798243200";
const SUNSET = "Wed, 30 Jun 2027 00:00:00 GMT";

function deprecationHeaders(successor: string) {
  return {
    Deprecation: DEPRECATED_AT,
    Sunset: SUNSET,
    Link: `</api/portal/notification${successor}>; rel="successor-version"`,
  };
}

const v1InboxHeaders = deprecationHeaders("/v2/inbox");
const v1ReadAllHeaders = deprecationHeaders("/v2/read-all");

function documentedHeaders(headers: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(headers).map(([name, example]) => [
      name,
      { schema: { type: "string" as const, example } },
    ]),
  );
}

const getInboxRoute = createRoute({
  method: "get",
  path: "/inbox",
  operationId: "getPortalNotificationInbox",
  tags: ["Portal notifications"],
  deprecated: true,
  summary: "List the current customer's notifications (deprecated, use v2)",
  middleware: [requireSessionOnly()] as const,
  request: { query: inboxQuerySchema },
  responses: {
    200: {
      ...jsonResponse("Customer-safe notification inbox", inboxResponseSchema),
      headers: documentedHeaders(v1InboxHeaders),
    },
    400: errorResponse("Invalid inbox cursor"),
    404: errorResponse("Not found"),
  },
});
const getInboxV2Route = createRoute({
  method: "get",
  path: "/v2/inbox",
  operationId: "getPortalNotificationInboxV2",
  tags: ["Portal notifications"],
  summary: "List the current customer's notifications, all kinds",
  middleware: [requireSessionOnly()] as const,
  request: { query: inboxQuerySchema },
  responses: {
    200: jsonResponse(
      "Customer-safe notification inbox",
      inboxV2ResponseSchema,
    ),
    400: errorResponse("Invalid inbox cursor"),
    404: errorResponse("Not found"),
  },
});
const markReadRoute = createRoute({
  method: "patch",
  path: "/{id}/read",
  operationId: "markPortalNotificationRead",
  tags: ["Portal notifications"],
  summary: "Mark a notification as read",
  middleware: [requireSessionOnly()] as const,
  request: { params: notificationParamSchema },
  responses: {
    200: jsonResponse("Updated notification state", mutationResponseSchema),
    404: errorResponse("Not found"),
  },
});
const markUnreadRoute = createRoute({
  method: "patch",
  path: "/{id}/unread",
  operationId: "markPortalNotificationUnread",
  tags: ["Portal notifications"],
  summary: "Mark a notification as unread",
  middleware: [requireSessionOnly()] as const,
  request: { params: notificationParamSchema },
  responses: {
    200: jsonResponse("Updated notification state", mutationResponseSchema),
    404: errorResponse("Not found"),
  },
});
const markAllReadRoute = createRoute({
  method: "patch",
  path: "/read-all",
  operationId: "markAllPortalNotificationsRead",
  tags: ["Portal notifications"],
  deprecated: true,
  summary:
    "Mark the notification kinds of the v1 inbox as read (deprecated, use v2)",
  middleware: [requireSessionOnly()] as const,
  responses: {
    200: {
      ...jsonResponse("Updated notification state", mutationResponseSchema),
      headers: documentedHeaders(v1ReadAllHeaders),
    },
    404: errorResponse("Not found"),
  },
});
const markAllReadV2Route = createRoute({
  method: "patch",
  path: "/v2/read-all",
  operationId: "markAllPortalNotificationsReadV2",
  tags: ["Portal notifications"],
  summary: "Mark all reachable customer notifications as read, all kinds",
  middleware: [requireSessionOnly()] as const,
  responses: {
    200: jsonResponse("Updated notification state", mutationResponseSchema),
    404: errorResponse("Not found"),
  },
});

type AdmissionRows = Parameters<NotificationInboxAdmission>[0];

/** The rows a version may list, each with the target it opens. */
async function listablePortalTargets(
  rows: AdmissionRows,
  personId: string,
  kinds: ReadonlySet<string>,
  executor: Executor,
  flags: CustomerPortalScope | null,
) {
  const customerRows = rows.filter(({ notification }) =>
    kinds.has(notification.kind ?? ""),
  );
  const flagged = await admitPortalNotifications(customerRows, executor, flags);
  return resolvePortalNotificationTargets(
    customerRows.filter(({ notification }) => flagged.has(notification.id)),
    personId,
    executor,
    flags,
  );
}

function customerNotificationRows(
  rows: Awaited<ReturnType<typeof listVisibleNotificationInbox>>["rows"],
  targets: ReadonlyMap<string, PortalNotificationTarget>,
) {
  return rows.flatMap(({ notification }) => {
    const kind = notification.kind;
    if (!kind) return [];

    // Generic notification title/body/eventData may contain internal terminology or staff
    // names. The portal receives only the customer event key and its request/comment target.
    const target = targets.get(notification.id);
    if (!target) return [];
    return [
      {
        id: notification.id,
        kind,
        isRead: notification.isRead === true,
        createdAt: notification.createdAt.toISOString(),
        targetKind: target.targetKind,
        requestRef: target.requestRef,
        commentId: target.commentId,
      },
    ];
  });
}

/** One read for both versions; `kinds` is what the version may list and count. */
async function readPortalInbox(
  identity: Awaited<ReturnType<typeof requireCustomerSession>>,
  query: z.infer<typeof inboxQuerySchema>,
  kinds: ReadonlySet<string>,
) {
  const cursor = query.cursor
    ? decodeNotificationInboxCursor(query.cursor)
    : undefined;
  if (query.cursor && !cursor) {
    throw new HTTPException(400, { message: "Invalid inbox cursor" });
  }
  // Read before the inbox transaction opens, so a cold cache takes no second connection.
  const flags = await customerPortalScope();
  // Targets resolved while admitting are the ones serialized: a second lookup after the
  // transaction could drop a row the count and cursor already include.
  const targets = new Map<string, PortalNotificationTarget>();
  let attemptTx: unknown = null;
  const result = await listVisibleNotificationInbox({
    userId: identity.userId,
    credentialCanReadTask: true,
    filter: query.filter,
    limit: query.limit,
    ...(cursor ? { cursor } : {}),
    // P4R2-M2: notifications of a project or workspace with the customer portal off are
    // neither listed nor counted. A row the portal cannot open (no kind of this version, or no
    // request the customer may still read) is neither listed nor counted either, so the bell
    // and the list always agree.
    admit: async (rows, tx, phase) => {
      if (tx !== attemptTx) {
        attemptTx = tx;
        targets.clear();
      }
      const found = await listablePortalTargets(
        rows,
        identity.personId,
        kinds,
        tx,
        flags,
      );
      if (phase === "page")
        for (const row of rows) {
          const target = found.get(row.notification.id);
          if (target && targets.size < query.limit)
            targets.set(row.notification.id, target);
        }
      return new Set(found.keys());
    },
  });
  return {
    data: customerNotificationRows(result.rows, targets),
    unreadCount: result.unreadCount,
    hasMore: result.nextCursor !== null,
    nextCursor: result.nextCursor,
  };
}

export const portalNotificationRouter = apiRouter()
  .openapi(getInboxRoute, async (c) => {
    const identity = await requireCustomerSession(c);
    const page = await readPortalInbox(identity, c.req.valid("query"), v1Kinds);
    for (const [name, value] of Object.entries(v1InboxHeaders))
      c.header(name, value);
    c.header("Cache-Control", "no-store");
    // Parsing enforces the closed v1 enums at runtime.
    return c.json(inboxResponseSchema.parse(page), 200);
  })
  .openapi(getInboxV2Route, async (c) => {
    const identity = await requireCustomerSession(c);
    const page = await readPortalInbox(identity, c.req.valid("query"), v2Kinds);
    c.header("Cache-Control", "no-store");
    return c.json(page, 200);
  })
  .openapi(markReadRoute, async (c) => {
    const identity = await requireCustomerSession(c);
    const updated = await markOwnReadableNotificationRead(
      c.req.valid("param").id,
      identity.userId,
      "read",
    );
    if (!updated) throw new HTTPException(404, { message: "Not found" });
    return c.json({ success: true }, 200);
  })
  .openapi(markUnreadRoute, async (c) => {
    const identity = await requireCustomerSession(c);
    const updated = await markOwnReadableNotificationRead(
      c.req.valid("param").id,
      identity.userId,
      "unread",
    );
    if (!updated) throw new HTTPException(404, { message: "Not found" });
    return c.json({ success: true }, 200);
  })
  .openapi(markAllReadRoute, async (c) => {
    const identity = await requireCustomerSession(c);
    // A v1 client never saw the newer kinds, so it must not mark them read.
    await markReadableNotificationsRead(identity.userId, v1Kinds);
    for (const [name, value] of Object.entries(v1ReadAllHeaders))
      c.header(name, value);
    return c.json({ success: true }, 200);
  })
  .openapi(markAllReadV2Route, async (c) => {
    const identity = await requireCustomerSession(c);
    await markReadableNotificationsRead(identity.userId, v2Kinds);
    return c.json({ success: true }, 200);
  });

export default portalNotificationRouter;
