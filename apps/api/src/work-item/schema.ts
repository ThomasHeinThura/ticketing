import { workItemCustomFieldsInput } from "../custom-field/schema";
import { z } from "../openapi";
import { COMMENT_BODY_MAX_NODES } from "./comment-schema";
import {
  MAX_WORK_ITEM_INSTANT_MS,
  MIN_WORK_ITEM_INSTANT_MS,
} from "./date-bounds";
import {
  DEFAULT_WORK_ITEM_LIST_LIMIT,
  MAX_WORK_ITEM_LIST_LIMIT,
  WORK_ITEM_SORT_DIRECTIONS,
  WORK_ITEM_SORT_FIELDS,
} from "./list-query";

// S4 (independent Opus security review of PR #271): Postgres `text`/`jsonb` both reject a
// NUL byte outright (`invalid byte sequence`), which reached the database unvalidated and
// came back as a masked 500 instead of this route's normal 400 -- for a NUL in `title`
// (`text`), in a `description` (`jsonb`) STRING VALUE, or even in a `description` OBJECT
// KEY (`{"a\u0000":1}` also 500s; Postgres jsonb rejects a NUL anywhere in the document,
// not only in values). `description` is opaque, arbitrary-shape JSON (this slice does not
// validate Tiptap document shape), so the check walks the whole value recursively rather
// than only checking the top level. Deliberately NOT a depth/size bound -- that is #261's
// F3 (unbounded `description`, no body-size limit), tracked separately; this only rejects
// the one byte Postgres cannot store at all, whatever the structure's size.
function containsNulByte(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some(containsNulByte);
  if (value !== null && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(
      ([key, entry]) => key.includes("\u0000") || containsNulByte(entry),
    );
  }
  return false;
}

const NO_NUL_BYTE_MESSAGE =
  "must not contain a NUL (\\u0000) byte -- Postgres text/jsonb columns reject it";

const workItemTitle = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE);

// `work_item.description` is `jsonb` (Tiptap document). Accepted as opaque JSON here --
// this slice does not validate Tiptap document shape, matching how `task`'s own
// description column is treated elsewhere in this codebase.
const workItemDescription = z
  .unknown()
  .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE);

// T4 (independent Opus security review of PR #271, delta round): a NUL in `projectId` or
// `key` reaches a raw `c.req.param()` read in this route's reach middleware
// (`require-work-item-reach.ts`, `workspaceAccess.fromProject` in the shared
// `workspace-access-middleware.ts`) BEFORE this schema ever validates -- `apiRouter`
// registers `middleware` ahead of the request validators (see `openapi.ts`'s own comment),
// so the actual 500/503 fix lives there, not here. These refines are still declared on the
// param schema for defence-in-depth and so the OpenAPI contract states the real
// constraint; they cannot substitute for the middleware-side fix.
export const projectIdParam = z.object({
  projectId: z
    .string()
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
});

export const workItemKeyParam = z.object({
  key: z
    .string()
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
});

export const workspaceIdParam = z.object({
  workspaceId: z
    .string()
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
});

// `PATCH /api/work-items/{key}` -- `WI-7`/`WI-8`. Every field OPTIONAL: this is a genuine
// partial update (only the fields supplied are changed), matching this codebase's own
// canonical-route convention for a PATCH body -- `workspace/schema.ts`'s
// `updateWorkspaceBody` (all-optional fields + a `.refine` requiring at least one), NOT
// `task`/`project`'s legacy full-replace PATCH controllers (`update-task.ts`,
// `update-project.ts`), which predate the canonical vocabulary and always require every
// field. `work-item/index.ts` is itself already a "canonical, non-legacy" mount (see that
// file's own comment), so this follows its own family's convention.
//
// Custom fields, workflow state and assignment have their own contracts.
// S3 (independent Opus security review of PR #271): `z.coerce.date()` accepts ANY value
// `new Date(...)` accepts -- a number (`8.64e15`, `true` as `1`, `0` as the epoch), or an
// ISO string past what Postgres's `timestamp` column can store. A JS `Date` beyond year
// 9999 serialises as an extended-year string (`+010000-...`) that Postgres rejects
// outright, and `±8.64e15` (the exact `Date` min/max in milliseconds) round-trips through
// `new Date()` without ever throwing, so both passed validation and then 500'd in the
// database instead of this route's normal 400 -- the same class of gap `ifMatchHeader`'s
// own `.refine` above closes for `If-Match`. Restricting to a plain, 4-digit-year ISO-8601
// string (never a bare number, never `true`/`false`, never the extended year format)
// closes it at the validation boundary: only what a caller could reasonably mean as a date
// is accepted, and everything else is a 400.
//
// T1/T2 (independent Opus security review of PR #271, delta round): the 1-9999 window
// below is enforced on the PARSED UTC INSTANT, not on the year as literally written --
// round 2 still 500'd on `0000-01-01T00:00:00Z` (no year 0 in Postgres) and on any offset
// that pushes the written year outside 1-9999 once converted to UTC
// (`0001-01-01T00:00:00+14:00` lands in year 0 UTC; `9999-12-31T23:59:59-14:00` lands in
// year 10000 UTC, serialised as `+010000-...`, which Postgres rejects). Checking
// `new Date(value).getTime()` against a millisecond bound (computed via `Date.UTC`, so it
// is the same instant Postgres will store) closes all of those in one comparison instead
// of a second string-shaped check.
//
// The lower bound is 1900-01-01T00:00:00Z UTC, not 0001, per T2: years 0001-0099 round-
// trip through Postgres correctly (`0049-06-01 00:00:00` is exactly what's stored), but
// come back WRONG on every read -- drizzle's `timestamp` (mode `date`) mapper turns that
// string back into a JS `Date` through V8's non-ISO parser, which treats two-digit-style
// years as 1950-2049 (`0049` -> `2049`, `0050` -> `1950`). That is a pre-existing
// driver/parser quirk affecting every `timestamp` column, not something this validator can
// fix on the read side -- but this PR is what first makes years 1-99 reachable on a
// user-writable field, so a caller that sends one gets back a silently different date. A
// service desk has no real use for a date before 1900, so raising the floor there removes
// the quirk's entire input range at the boundary instead of patching the read path.
// `work_item.start_date`/`due_date` are Postgres `timestamp`, whose actual range
// (4713 BC - 294276 AD) is far wider than 1900-9999 -- narrower on purpose, since nothing
// in `work-items.md` calls for a date outside a normal calendar year.
const ISO_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

// `MIN_/MAX_WORK_ITEM_INSTANT_MS` now live in `./date-bounds.ts` (#320 security
// review, S1/S2) -- both this schema's own write-side validation and
// `list-query.ts`'s cursor-decode validation need the identical bound, and a plain
// `schema.ts` re-export of them would create an import cycle with `list-query.ts`
// (which this file already imports from, for `WORK_ITEM_SORT_FIELDS`/
// `WORK_ITEM_SORT_DIRECTIONS`). See that file's own comment for the full incident.

// Independent Opus security review of PR #271, delta round, "not a finding" note (also
// closed here since it is the same class): `new Date("2026-02-31T00:00:00Z")` does not
// throw or return `NaN` --
// JS `Date` parsing normalises an out-of-range calendar component (day 31 in a
// 28/29/30-day month, hour 24, a nonexistent leap second) into the NEXT valid date-time
// rather than rejecting it, which is how that string was silently stored as
// `2026-03-03`. Rebuilding the instant from the LITERAL written components (never the
// offset -- calendar validity is about the wall-clock digits as written, not the instant
// they resolve to) and checking every field round-trips exactly catches that rollover
// before it ever reaches the database.
function isRealCalendarDateTime(match: RegExpMatchArray): boolean {
  const [, y, mo, d, h, mi, s, frac] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  const millis = frac ? Number(frac.slice(1, 4).padEnd(3, "0")) : 0;

  const rebuilt = new Date(
    Date.UTC(year, month - 1, day, hour, minute, second, millis),
  );
  return (
    rebuilt.getUTCFullYear() === year &&
    rebuilt.getUTCMonth() === month - 1 &&
    rebuilt.getUTCDate() === day &&
    rebuilt.getUTCHours() === hour &&
    rebuilt.getUTCMinutes() === minute &&
    rebuilt.getUTCSeconds() === second
  );
}

const workItemDateTime = z
  .string()
  .regex(
    ISO_DATE_TIME_PATTERN,
    'must be an ISO-8601 date-time string, e.g. "2026-01-01T00:00:00.000Z"',
  )
  .refine((value) => !Number.isNaN(new Date(value).getTime()), {
    message: "must be a valid date-time",
  })
  .refine(
    (value) => {
      const match = value.match(ISO_DATE_TIME_PATTERN);
      return match !== null && isRealCalendarDateTime(match);
    },
    {
      message:
        "must be a real calendar date-time -- no rollover (e.g. February 31, hour 24)",
    },
  )
  .refine(
    (value) => {
      const ms = new Date(value).getTime();
      return ms >= MIN_WORK_ITEM_INSTANT_MS && ms <= MAX_WORK_ITEM_INSTANT_MS;
    },
    {
      message:
        "must be between 1900-01-01T00:00:00.000Z and 9999-12-31T23:59:59.999Z, as a UTC instant",
    },
  )
  .transform((value) => new Date(value));

/**
 * Lifecycle date-pair invariant, shared by every writer. Either endpoint may be absent or
 * explicitly cleared; equality is valid. Callers that patch only one endpoint must merge the
 * submitted value with the locked row before invoking this predicate.
 */
export function workItemDatePairIsInvalid(
  startDate: Date | null | undefined,
  dueDate: Date | null | undefined,
): boolean {
  return (
    startDate instanceof Date &&
    dueDate instanceof Date &&
    startDate.getTime() > dueDate.getTime()
  );
}

export function workItemDatePairValidationMessage(
  field: "startDate" | "dueDate",
): string {
  return field === "startDate"
    ? "startDate: must be earlier than or equal to dueDate"
    : "dueDate: must be later than or equal to startDate";
}

// Initial optional fields share the canonical edit validators; creation is atomic.
export const createWorkItemBody = z.object({
  // `WI-1`: every work item has exactly one type, required on create. T4 (independent
  // Opus security review of PR #271, delta round): a NUL in `typeId` reached
  // `createWorkItem`'s type lookup and 500'd, the same class S4 already closed for
  // `title`/`description` -- same fix, same message.
  typeId: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
  title: workItemTitle,
  description: workItemDescription.optional(),
  priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
  startDate: workItemDateTime.nullable().optional(),
  dueDate: workItemDateTime.nullable().optional(),
  labelIds: z
    .array(
      z
        .string()
        .min(1)
        .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
    )
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, "Duplicate labels")
    .optional(),
  assigneeId: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
    .optional(),
  // `WI-5`: create from a work-item template. Explicit fields in this body win; the template
  // fills `description`, `labelIds` and a linked checklist, and never assignee or dates.
  templateId: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
    .optional(),
  // CF-3/CF-4/CF-5: custom field values travel inside the work item payload.
  customFields: workItemCustomFieldsInput,
  // A-03: raise the request for a customer of the project's organisation (needs
  // `work_item:update` as well as `work_item:create`; 422 for anyone else).
  requesterId: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
    .optional()
    .openapi({
      description:
        "A-03: the request's requester, an active customer of the project's organisation " +
        "(422 otherwise). Requires work_item:update as well as work_item:create.",
    }),
  customerVisibility: z
    .enum(["private", "organisation"])
    .optional()
    .openapi({
      description:
        "CP-16: `organisation` shares the item with the customer organisation of the project " +
        "(default `private`). Requires work_item:update as well as work_item:create; 422 when " +
        "the project's customer portal is off.",
    }),
});

export const updateWorkItemBody = z
  .object({
    title: workItemTitle.optional(),
    // Same "opaque JSON, not validated as a Tiptap document" treatment as
    // `createWorkItemBody.description` -- nullable here (unlike create) because a partial
    // update may legitimately CLEAR a description that already has a value.
    description: workItemDescription.nullable().optional(),
    priority: z.enum(["low", "medium", "high", "urgent"]).nullable().optional(),
    startDate: workItemDateTime.nullable().optional(),
    dueDate: workItemDateTime.nullable().optional(),
    labelIds: z
      .array(
        z
          .string()
          .min(1)
          .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
      )
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length, "Duplicate labels")
      .optional(),
    customFields: workItemCustomFieldsInput,
    // A-03: name a customer of the project's organisation as the requester, or null to clear.
    requesterId: z
      .string()
      .min(1)
      .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
      .nullable()
      .optional()
      .openapi({
        description:
          "A-03: the request's requester, an active customer of the project's organisation " +
          "(422 otherwise); null clears it. The portal then lists the item as that " +
          "customer's own request.",
      }),
    customerVisibility: z
      .enum(["private", "organisation"])
      .optional()
      .openapi({
        description:
          "CP-16: `organisation` shares the item with the customer organisation of the project; " +
          "`private` unshares it (the requester and participants keep their access). 422 when " +
          "sharing in a project whose customer portal is off or an item from a force-private " +
          "request type.",
      }),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: "At least one field must be supplied",
  });

// `WI-7`: "Concurrent edits use optimistic concurrency on `version`
// (`work_item.version`, `api-design.md`'s `If-Match` convention) ... every other field
// write is version-checked" -- i.e. every write this endpoint makes (rank, `WI-11`, is the
// one named exception, and rank has its own separate route). So, unlike
// `api-design.md`'s generic per-resource wording ("`PATCH` MAY send `If-Match`"), this
// domain rule makes the header REQUIRED for work-item field updates specifically, not
// optional -- a caller with no asserted version has nothing for the mandated
// compare-and-swap to check against. JUDGMENT CALL, flagged in the PR body rather than
// silently relaxed to optional.
//
// Header value is the quoted version string per `api-design.md` (`If-Match: "<version>"`,
// the same quoted-token shape as an `ETag`) -- accepted with or without the quotes since
// real HTTP clients vary, but always digits underneath.
//
// `work_item.version` is a Postgres `integer` (`database/schema.ts`), max 2147483647 --
// the regex above only shapes the string as "digits, optionally quoted", so an
// out-of-range value like `99999999999999999999` passed the regex, reached the `WHERE
// version = $assertedVersion` comparison in `update-work-item.ts`, and Postgres rejected
// the out-of-range integer literal with a 500 instead of this route's normal 400/404/409.
// The `.refine` below rejects it at the validation boundary instead, matching every other
// out-of-range/malformed-input case this route already answers with 400.
const POSTGRES_INTEGER_MAX = 2147483647;

export const ifMatchHeader = z.object({
  "if-match": z
    .string()
    .regex(
      /^"?\d+"?$/,
      'If-Match must be the work item\'s current version, e.g. "3"',
    )
    .refine(
      (value) => Number(value.replaceAll('"', "")) <= POSTGRES_INTEGER_MAX,
      `If-Match must not exceed ${POSTGRES_INTEGER_MAX} (work_item.version is a Postgres integer)`,
    ),
});

// #310: `GET /api/projects/{projectId}/work-items` query. Every field optional (a
// `RouteParameter` cannot itself be optional -- same shape as `task/schema.ts`'s
// `listTasksQuery`), strictly validated so an unknown/malformed value is always the
// project's standard 400, never a 500 or a silently-ignored filter.
//
// A NUL byte anywhere in a query string value reaches `pg` unvalidated the same way
// S4/T4 (above) found for body/path values -- every string field below carries the
// same `containsNulByte` refine for that reason.
const noNulByte = (label: string) =>
  z
    .string()
    .refine(
      (value) => !containsNulByte(value),
      `${label} ${NO_NUL_BYTE_MESSAGE}`,
    );

// `docs/01-architecture/api-design.md:107-134`: "`&limit=50 (default 50, max 200)`".
// Query values arrive as strings; `z.coerce.number()` on an empty/non-numeric string
// coerces to `NaN`/`0` rather than throwing, so the explicit `int().min().max()` pipe
// below is what actually rejects a malformed value with a clean 400 (mirroring
// `task/schema.ts`'s own `pagingNumber` helper, which guards the same class of input
// with a regex instead -- either closes it; this one stays closer to the plain
// `z.coerce` idiom already used for `page`).
const limitQueryParam = z.coerce
  .number()
  .int()
  .min(1)
  .max(MAX_WORK_ITEM_LIST_LIMIT)
  .optional();

// `due_before=2026-10-01`, per `api-design.md`'s own literal example -- a plain
// calendar date (not a full timestamp; there is no time-of-day component to a "before
// this date" filter). Validated the same way `workItemDateTime` validates a full
// instant: real calendar digits (no February-31-style rollover), not merely
// regex-shaped.
const WORK_ITEM_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
function isRealCalendarDate(match: RegExpMatchArray): boolean {
  const [, y, mo, d] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const rebuilt = new Date(Date.UTC(year, month - 1, day));
  return (
    rebuilt.getUTCFullYear() === year &&
    rebuilt.getUTCMonth() === month - 1 &&
    rebuilt.getUTCDate() === day
  );
}
const workItemDateOnly = z
  .string()
  .refine(
    (value) => !containsNulByte(value),
    `due_before ${NO_NUL_BYTE_MESSAGE}`,
  )
  .refine(
    (value) => WORK_ITEM_DATE_PATTERN.test(value),
    "due_before must be a calendar date, e.g. 2026-10-01",
  )
  .refine((value) => {
    const match = value.match(WORK_ITEM_DATE_PATTERN);
    return match !== null && isRealCalendarDate(match);
  }, "due_before must be a real calendar date -- no rollover");

const WORK_ITEM_PRIORITY_VALUES = ["low", "medium", "high", "urgent"] as const;

// Comma-separated priority values, e.g. `priority=high,urgent` -- every value must be
// one of the four known priorities, so a typo or an attempt to filter on anything else
// is a 400, not a filter that silently matches nothing.
const workItemPriorityFilter = z
  .string()
  .refine((value) => !containsNulByte(value), `priority ${NO_NUL_BYTE_MESSAGE}`)
  .refine(
    (value) =>
      value
        .split(",")
        .every((entry) =>
          (WORK_ITEM_PRIORITY_VALUES as readonly string[]).includes(entry),
        ),
    `priority must be a comma-separated list of: ${WORK_ITEM_PRIORITY_VALUES.join(", ")}`,
  );

export const listWorkItemsQuery = z.object({
  cursor: noNulByte("cursor").max(2048).optional(),
  limit: limitQueryParam,
  // Comma-separated `work_item.state_id` values. Not cross-checked against the
  // project's own states here (an id from a different project/workspace simply
  // matches nothing, since `state_id` is already scoped by this route's `projectId`
  // filter) -- narrower than a full existence check, but never widens what is
  // returned.
  state: noNulByte("state").optional(),
  // `me | <personId> | none`, per `api-design.md`'s own example. `label` (also in that
  // example) is deliberately NOT implemented here: `work_item_label` (the join table
  // `work-items.md`'s own Data section names) does not exist in the schema yet --
  // `index.ts`'s file comment already flags this identical gap for `WI-8`'s label
  // editing. Filtering by a join table that cannot yet be populated would be
  // unimplementable, not merely incomplete; deferred to whichever slice adds the
  // table, flagged in the PR body rather than guessed at.
  assignee: noNulByte("assignee").optional(),
  priority: workItemPriorityFilter.optional(),
  due_before: workItemDateOnly.optional(),
  // P5 agile planning: only the items in this cycle or module (ids; another project's
  // matches nothing because the route already scopes by project).
  cycle: noNulByte("cycle").max(128).optional(),
  module: noNulByte("module").max(128).optional(),
  // WI-21: active rows are the default. Archived/deleted rows are visible only when
  // the caller explicitly selects a lifecycle state; reach and project scope are
  // still enforced independently by the route.
  lifecycle: z
    .enum(["active", "archived", "deleted"])
    .default("active")
    .openapi({
      description:
        'WI-21: defaults to "active"; select "archived" or "deleted" to reveal those rows.',
    }),
  sort: z.enum(WORK_ITEM_SORT_FIELDS).optional(),
  dir: z.enum(WORK_ITEM_SORT_DIRECTIONS).optional(),
});

export type ListWorkItemsQuery = z.infer<typeof listWorkItemsQuery>;

export { DEFAULT_WORK_ITEM_LIST_LIMIT };

// `assignment.md` § API: `POST /api/work-items/{key}/assign`. The assignee is a PERSON id
// (`AS-6` -- identity, not display name; comparisons are by id). `expectedCurrentAssigneeId`
// is the spec's targeted-reassign guard: omitted/null means "only while unassigned"; a
// string means "only while still held by this person". A mismatch is a 409, never a silent
// overwrite (`AS-9`: work is never silently unassigned, and by symmetry never silently
// reassigned). Same NUL-byte rule as every other text field in this file (S4/T4).
// `POST /api/work-items/{key}/parent` (`relations-and-hierarchy.md` § API). The proposed
// new parent, addressed by its own permanent key -- same identifier shape as the route's
// own `{key}` path param, not a raw internal id (nothing else in this route family
// accepts a raw `work_item.id` from a caller).
export const setWorkItemParentBody = z.object({
  parentKey: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
});

// `POST /api/v2/work-items/{key}/move` (`RH-12`). `moveChildren` is REQUIRED, never defaulted: the
// caller must have chosen between moving the whole subtree and detaching the direct children,
// which the UI states plainly before confirming.
export const moveWorkItemBody = z.object({
  targetProjectId: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
  moveChildren: z.boolean(),
});

// `POST /api/work-items/{key}/transition` (issue #442, `workflows.md`). `toStateTemplateId`
// is a `state_template.id` -- the same id `GET /transitions` returns per offer -- never a
// project's own concrete `state.id` (`WF-2`'s own template/state distinction). `note` is
// optional at the schema level; `WF-10`'s `notePolicy: "required"` enforcement (422 when
// absent) is the controller's own job, since it depends on the matched transition's row,
// not on this request body alone.
export const transitionWorkItemBody = z.object({
  toStateTemplateId: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
  note: z
    .string()
    .max(10_000)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
    .optional(),
});

export const assignWorkItemBody = z.object({
  assigneeId: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
  expectedCurrentAssigneeId: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
    .nullable()
    .optional(),
});

// `DELETE /api/work-items/{key}/assign` (#723): the optional expected-holder precondition.
// A query parameter because DELETE carries no body. Present: the clear only proceeds while
// that person still holds the item (anything else, including "now unassigned", is a 409
// and writes nothing). Absent: the legacy authority-pinned behaviour.
export const unassignWorkItemQuery = z.object({
  expectedAssigneeId: z
    .string()
    .min(1)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
    .optional(),
});

// `POST /api/work-items/{key}/rank` (`WI-11`) -- see `controllers/rank-work-item.ts`'s
// own doc comment for the full "why this shape" reasoning (a judgment call, since
// nothing in this file declared a contract for it before this slice). At least one of
// `beforeId`/`afterId` is required -- enforced by the `.refine` below, not merely by
// both being optional, so an empty `{}` body is a 400 at the validation boundary rather
// than reaching the controller's own equivalent runtime check.
const rankNeighbourId = z
  .string()
  .min(1)
  .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE);

export const rankWorkItemBody = z
  .object({
    beforeId: rankNeighbourId.nullable().optional(),
    afterId: rankNeighbourId.nullable().optional(),
  })
  .refine((body) => Boolean(body.beforeId) || Boolean(body.afterId), {
    message: "At least one of beforeId or afterId is required",
  });

// `POST /api/work-items/bulk` -- see `controllers/bulk-work-items.ts`'s own doc comment
// for per-item authorization and durable deletion semantics. `workspaceId` scopes the whole batch to one workspace
// (the spec's own route table: "work_item:read (workspace)") -- there is no path
// parameter for this flat, non-project-scoped route to carry it in instead.
const bulkWorkItemKey = z
  .string()
  .min(1)
  .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE);

const MAX_BULK_WORK_ITEMS = 500;

export const bulkWorkItemsBody = z
  .object({
    workspaceId: z
      .string()
      .min(1)
      .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE),
    workItemKeys: z.array(bulkWorkItemKey).min(1).max(MAX_BULK_WORK_ITEMS),
    operation: z.enum([
      "delete",
      "assign",
      "set_priority",
      "archive",
      "transition",
      "add_label",
      "remove_label",
      "set_due_date",
      "set_customer_visibility",
    ]),
    expectedCurrentAssigneeIds: z
      .preprocess(
        (raw: Record<string, string | null>, ctx) => {
          // Zod record intentionally skips __proto__; reject it before that normalization.
          if (
            raw &&
            typeof raw === "object" &&
            Object.keys(raw).some((key) =>
              ["__proto__", "prototype", "constructor"].includes(key),
            )
          ) {
            ctx.addIssue({
              code: "custom",
              message: "Unsafe expected-holder key",
            });
            return z.NEVER;
          }
          return raw;
        },
        z.record(bulkWorkItemKey, bulkWorkItemKey.nullable()),
      )
      .optional(),
    labelId: bulkWorkItemKey.optional(),
    dueDate: workItemDateTime.nullable().optional(),
    // Required by `.refine` below when `operation === "set_customer_visibility"` (`CP-16`).
    customerVisibility: z.enum(["private", "organisation"]).optional(),
    // Required by `.refine` below only when `operation === "assign"`.
    assigneeId: z
      .string()
      .min(1)
      .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
      .optional(),
    // Required by `.refine` below when `operation === "set_priority"` (`null` clears priority).
    priority: z.enum(["low", "medium", "high", "urgent"]).nullable().optional(),
    // Required by `.refine` below when `operation === "transition"` (`state_template.id`).
    toStateTemplateId: z
      .string()
      .min(1)
      .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
      .optional(),
  })
  .superRefine((body, ctx) => {
    const holders = body.expectedCurrentAssigneeIds;
    if (
      holders !== undefined &&
      (body.operation !== "assign" ||
        Object.keys(holders).some(
          (key) =>
            ["__proto__", "prototype", "constructor"].includes(key) ||
            !body.workItemKeys.includes(key),
        ) ||
        body.workItemKeys.some((key) => !Object.hasOwn(holders, key)))
    )
      ctx.addIssue({
        code: "custom",
        path: ["expectedCurrentAssigneeIds"],
        message: "Expected holders must match every selected work item exactly",
      });
    if (
      (body.operation === "add_label" || body.operation === "remove_label") &&
      !body.labelId
    )
      ctx.addIssue({
        code: "custom",
        path: ["labelId"],
        message: "labelId is required for label operations",
      });
    if (body.operation === "set_due_date" && body.dueDate === undefined)
      ctx.addIssue({
        code: "custom",
        path: ["dueDate"],
        message: "dueDate is required when setting due date",
      });
  })
  .refine(
    (body) =>
      body.operation !== "assign" || typeof body.assigneeId === "string",
    { message: 'assigneeId is required when operation is "assign"' },
  )
  .refine(
    (body) => body.operation !== "set_priority" || body.priority !== undefined,
    { message: 'priority is required when operation is "set_priority"' },
  )
  .refine(
    (body) =>
      body.operation !== "set_customer_visibility" ||
      body.customerVisibility !== undefined,
    {
      message:
        'customerVisibility is required when operation is "set_customer_visibility"',
    },
  )
  .refine(
    (body) =>
      body.operation !== "transition" ||
      typeof body.toStateTemplateId === "string",
    { message: 'toStateTemplateId is required when operation is "transition"' },
  );

// `GET /api/work-items/{key}/activity` -- opaque cursor pagination, the same
// `cursor`/`limit` shape as `listWorkItemsQuery` above (`api-design.md`'s convention).
export const listWorkItemActivityQuery = z.object({
  cursor: z
    .string()
    .max(2048)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  comment: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/u)
    .optional(),
});

export const commentMentionPreflightBody = z.object({
  personIds: z.array(z.string().min(1)).max(COMMENT_BODY_MAX_NODES),
  visibility: z.enum(["public", "internal"]),
});

export const commentMentionCandidatesQuery = z.object({
  visibility: z.enum(["public", "internal"]),
});

// `GET /api/work-items/{key}/comments/{id}/versions` (CA-17): every version
// body may be 256 KiB, so this history page has a smaller fixed upper bound.
export const listCommentVersionsQuery = z.object({
  cursor: z
    .string()
    .min(1)
    .max(512)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
    .optional(),
  limit: z.coerce.number().int().min(1).max(10).optional(),
});

export const hierarchyChildrenQuery = z.object({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
