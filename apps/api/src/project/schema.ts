import { z } from "../openapi";
import { ALLOWED_URL_PROTOCOLS } from "../utils/assert-public-destination";
import { commentVisibility } from "../work-item/comment-schema";
import {
  MAX_WORK_ITEM_INSTANT_MS,
  MIN_WORK_ITEM_INSTANT_MS,
} from "../work-item/date-bounds";

export const projectParam = z.object({ id: z.string() });

// S1 (Opus security review of PR #438): same NUL-byte rejection rule PR #271's Opus
// review set for `work-item/schema.ts` ("Postgres text/jsonb columns reject a NUL byte
// outright, which reached the database unvalidated and came back as a masked 500
// instead of this route's normal 400") -- mirrored here rather than imported, since
// `work-item/schema.ts` does not export its own copy.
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

/** A required, NUL-byte-safe, length-bounded text field -- the shape every string field
 * below needs (S1/S3, Opus review of PR #438). `max` defaults to 200, matching
 * `workspace/schema.ts`'s own short-label convention (`name`: 100, `role`: 100) scaled up
 * slightly for a title-like field; callers needing a different bound (a URL, a long
 * description) pass their own. */
function nulSafeText(max = 200) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE);
}

/** Same as `nulSafeText`, but for an id-shaped field that must not be empty-checked with
 * `.min(1)` beyond "not blank" and needs no content length bound beyond what a cuid2 (or
 * similar) id ever is -- matches `work-item/schema.ts`'s `projectIdParam`/`workItemKeyParam`
 * treatment of ids (NUL-byte refine only, no arbitrary max). */
const nulSafeId = z
  .string()
  .min(1)
  .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE);

// B2/S2 (Opus security review of PR #438, live-reproduced): `z.string().url()` alone
// accepts any URL scheme -- a `javascript:`/`data:` document link stored and later
// rendered by a client is a stored-XSS vector. Reuses `assert-public-destination.ts`'s
// own `ALLOWED_URL_PROTOCOLS` allowlist (the exact check that module already enforces
// for outbound webhook destinations) rather than a second, independently-typed scheme
// list -- but NOT that module's `assertPublicDestination` itself, which also does
// DNS/SSRF resolution appropriate for a URL this server actually FETCHES (a webhook
// destination); a document link is stored and never fetched server-side, so only the
// synchronous scheme check applies here.
const documentLinkUrl = z
  .string()
  .max(2048)
  .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
  .refine(
    (value) => {
      try {
        return (ALLOWED_URL_PROTOCOLS as readonly string[]).includes(
          new URL(value).protocol,
        );
      } catch {
        return false;
      }
    },
    { message: "must be an http(s) URL" },
  );

// S2 (Opus security review of PR #438, live-reproduced with 3000000000): the database
// column is a plain Postgres `integer` (max 2147483647); an out-of-range value reached
// the insert unvalidated and 500'd instead of this route's normal 400.
const PG_INTEGER_MAX = 2147483647;
const boundedNonNegativeInt = z.number().int().min(0).max(PG_INTEGER_MAX);

// Issue #25's bounded slice (stakeholders, milestones, prerequisites, document links).
// Same ISO-8601 date-time hardening `work-item/schema.ts`'s `workItemDateTime` uses
// (Postgres `timestamp` range/rollover/NUL-byte pitfalls, S3/T1/T2 of PR #271's Opus
// review) -- reusing `date-bounds.ts`'s shared instant bounds rather than a second,
// independently-typed copy of the constants, so the two never drift.
const ISO_DATE_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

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

const projectDateTime = z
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

// F1 (delta Opus review of PR #438): these four path params are read directly by their
// controllers from `c.req.valid("param")`, never through `workspaceAccess.fromProject()`'s
// own NUL-byte guard (which only covers the shared `id` -- the project id -- via its
// `"project"` lookup case). `nulSafeId` closes the same gap here that `personId` (line
// ~207) already closed for a body field.
export const milestoneParam = z.object({
  id: z.string(),
  milestoneId: nulSafeId,
});

export const prerequisiteParam = z.object({
  id: z.string(),
  prerequisiteId: nulSafeId,
});

export const stakeholderParam = z.object({
  id: z.string(),
  stakeholderId: nulSafeId,
});

export const documentLinkParam = z.object({
  id: z.string(),
  documentLinkId: nulSafeId,
});

export const createMilestoneBody = z.object({
  name: nulSafeText(),
  date: projectDateTime,
  // Whether the customer portal shows it; omitted means shown.
  customerVisible: z.boolean().optional(),
});

const milestoneChanges = z.object({
  name: nulSafeText().optional(),
  date: projectDateTime.optional(),
  // Sets or clears `reachedAt`: `true` stamps it "now"; `false` clears it back to
  // not-yet-reached. Projects-and-engagements.md: "The current milestone is derived
  // as the first not yet reached" -- this is the one field that moves that pointer.
  reached: z.boolean().optional(),
  customerVisible: z.boolean().optional(),
});
const hasMilestoneEdits = (changes: z.infer<typeof milestoneChanges>) =>
  Object.values(changes).some((field) => field !== undefined);
export const updateMilestoneBody = milestoneChanges
  .extend({
    changes: milestoneChanges
      .strict()
      .refine(hasMilestoneEdits)
      .openapi({ minProperties: 1 })
      .optional(),
    expected: z
      .strictObject({
        name: z.string(),
        date: projectDateTime,
        reachedAt: projectDateTime.nullable(),
        customerVisible: z.boolean(),
      })
      .optional(),
  })
  .refine(
    ({ changes, expected, ...flat }) =>
      changes || expected
        ? !!changes && !!expected && !hasMilestoneEdits(flat)
        : hasMilestoneEdits(flat),
    "send flat milestone fields or changes with the current milestone in expected",
  )
  .openapi({
    oneOf: [
      {
        properties: { changes: {}, expected: {} },
        required: ["changes", "expected"],
        not: {
          anyOf: Object.keys(milestoneChanges.shape).map((key) => ({
            properties: { [key]: {} },
            required: [key],
          })),
        },
      },
      {
        anyOf: Object.keys(milestoneChanges.shape).map((key) => ({
          properties: { [key]: {} },
          required: [key],
        })),
        not: {
          anyOf: [
            { properties: { changes: {} }, required: ["changes"] },
            { properties: { expected: {} }, required: ["expected"] },
          ],
        },
      },
    ],
  });

const OWNER_SIDES = ["us", "customer", "both"] as const;

export const createPrerequisiteBody = z.object({
  title: nulSafeText(),
  ownerSide: z.enum(OWNER_SIDES),
  dueDate: projectDateTime.nullable().optional(),
  isBlocking: z.boolean().optional(),
});

export const updatePrerequisiteBody = z
  .object({
    title: nulSafeText().optional(),
    ownerSide: z.enum(OWNER_SIDES).optional(),
    dueDate: projectDateTime.nullable().optional(),
    isBlocking: z.boolean().optional(),
    // `PR-11`: ticking off is staff-only, structurally -- see `prerequisiteTable`'s own
    // `database/schema.ts` comment. Sets or clears `completedAt`.
    completed: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: "at least one field must be supplied",
  });

export const createStakeholderBody = z.object({
  personId: nulSafeId,
  role: nulSafeText(100),
  escalationOrder: boundedNonNegativeInt,
  escalationWaitMinutes: boundedNonNegativeInt.optional(),
});

export const updateStakeholderBody = z
  .object({
    role: nulSafeText(100).optional(),
    escalationOrder: boundedNonNegativeInt.optional(),
    escalationWaitMinutes: boundedNonNegativeInt.optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: "at least one field must be supplied",
  });

/** The Documents register's entry types (0216, U-15; decision of 3 Nov 2026). */
export const DOCUMENT_LINK_KINDS = [
  "contract",
  "sow",
  "design",
  "handover",
  "other",
] as const;

const documentLinkKind = z.enum(DOCUMENT_LINK_KINDS);

/** Optional note, at most 2,000 characters (the column's CHECK); null clears it. */
const documentLinkDescription = z
  .string()
  .max(2000)
  .refine((value) => !containsNulByte(value), NO_NUL_BYTE_MESSAGE)
  .nullable();

export const createDocumentLinkBody = z.object({
  url: documentLinkUrl,
  title: nulSafeText(),
  kind: documentLinkKind.optional(),
  description: documentLinkDescription.optional(),
  customerVisible: z.boolean().optional(),
});

export const updateDocumentLinkBody = z
  .object({
    url: documentLinkUrl.optional(),
    title: nulSafeText().optional(),
    kind: documentLinkKind.optional(),
    description: documentLinkDescription.optional(),
    customerVisible: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: "at least one field must be supplied",
  });

export const workspaceIdQuery = z.object({ workspaceId: z.string() });

// PR-13: a project key (stored as `project.slug`, the prefix of every work item key) is 2-15
// uppercase letters. Create always enforces it. Update enforces it only when the key CHANGES
// (`update-project.ts`): projects created before this rule may hold a legacy key, and the
// general-settings form re-sends the stored key on every save, so a blanket check would
// make those projects uneditable.
export const PROJECT_KEY_PATTERN = /^[A-Z]{2,15}$/;
export const PROJECT_KEY_MESSAGE =
  "PR-13: a project key is 2-15 uppercase letters (A-Z)";
export const projectKey = z
  .string()
  .regex(PROJECT_KEY_PATTERN, PROJECT_KEY_MESSAGE);

// PR-10: calendar dates, `YYYY-MM-DD`, no time-of-day.
const projectCalendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a calendar date, YYYY-MM-DD")
  .refine(
    (value) => {
      const rebuilt = new Date(`${value}T00:00:00.000Z`);
      return (
        !Number.isNaN(rebuilt.getTime()) &&
        rebuilt.toISOString().slice(0, 10) === value &&
        rebuilt.getUTCFullYear() >= 1900
      );
    },
    { message: "must be a real calendar date" },
  );

export const listProjectsQuery = z.object({
  workspaceId: z.string(),
  includeArchived: z.string().optional().openapi({
    description: 'Pass "true" to include archived projects in the list.',
  }),
  includeDeleted: z
    .string()
    .optional()
    .openapi({
      description:
        'PR-16: pass "true" to also reveal soft-deleted projects (within their 30-day ' +
        "recovery window). Independent of includeArchived.",
    }),
});

export const resolveProjectKeyQuery = z.object({
  workspaceId: z.string(),
  key: z.string().min(1).max(64),
});

export const resolveProjectKeySchema = z.object({ slug: z.string() });

export const createProjectBody = z.object({
  name: z.string(),
  workspaceId: z.string(),
  icon: z.string(),
  slug: projectKey,
  kind: z.enum(["project", "managed_service"]).default("project"),
  supportLevel: z.enum(["L1", "L2", "L3"]).nullable().optional(),
  serviceCalendarId: nulSafeId.nullable().optional(),
  organisationId: nulSafeId
    .nullable()
    .optional()
    .openapi({
      description:
        "The customer organisation this project serves. Omit or null for an internal " +
        "project. Chosen at creation only: it must be an active customer organisation and " +
        "cannot be changed by a later update.",
    }),
});

// `parentId` and `ownerTeamId` are deliberately NOT fields here: they are the reach-affecting
// fields and travel only through `PATCH /api/projects/{id}/ownership`. The object is not
// strict, so a client that sends them anyway has them dropped, never written
// (`project-ownership.test.ts` pins this).
//
// PTM-04: the PUT applies only the known fields it carries. The four base fields are optional
// like every other field, an omitted one is unchanged, and a body with no known field is
// invalid. Flat writes to the same field are last-writer-wins,
// and a client that sends all four base fields still overwrites them (retained compatibility).
const projectUpdateFields = z.object({
  name: z.string().optional(),
  icon: z.string().optional(),
  slug: z
    .string()
    .optional()
    .openapi({
      description:
        "PR-13: when it differs from the stored key it must be 2-15 uppercase letters. " +
        "Existing work items keep the old prefix (PR-14). Omit to leave the key unchanged.",
    }),
  description: z.string().optional(),
  managerId: nulSafeId
    .nullable()
    .optional()
    .openapi({
      description:
        "PR-6: the project manager. Must be an active person on the project roster. " +
        "Omit to leave unchanged, null to clear. Needs project:manage_settings.",
    }),
  startDate: projectCalendarDate.nullable().optional().openapi({
    description:
      "PR-10: YYYY-MM-DD. Omit to leave unchanged, null to clear. Needs project:manage_settings.",
  }),
  endDate: projectCalendarDate.nullable().optional().openapi({
    description:
      "Optional end date, YYYY-MM-DD; not before the start date. Needs project:manage_settings.",
  }),
  defaultAssigneeId: nulSafeId
    .nullable()
    .optional()
    .openapi({
      description:
        "AS-11: assigned to work items created with no assignee. Must be an active person on " +
        "the project roster. Omit to leave unchanged, null to clear. Needs project:manage_settings.",
    }),
  kind: z.enum(["project", "managed_service"]).optional(),
  supportLevel: z.enum(["L1", "L2", "L3"]).nullable().optional(),
  serviceCalendarId: nulSafeId.nullable().optional(),
  defaultCommentVisibility: commentVisibility.optional().openapi({
    description:
      "CA-2: the visibility the comment composer starts on for this project. Omit to " +
      "leave it unchanged. Sending the field requires the strict project:manage_settings " +
      "capability (and the matching API-key scope), not just project:update.",
  }),
});

const conditionalProjectChanges = projectUpdateFields
  .omit({ serviceCalendarId: true })
  .strict();
const conditionalProjectExpected = conditionalProjectChanges.extend({
  icon: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
});
export type ProjectFieldPrecondition = z.infer<
  typeof conditionalProjectExpected
>;

export const updateProjectBody = projectUpdateFields
  .extend({
    changes: conditionalProjectChanges.openapi({ minProperties: 1 }).optional(),
    expected: conditionalProjectExpected
      .openapi({ minProperties: 1 })
      .optional(),
  })
  .refine(({ changes, expected, ...flat }) => {
    if (!changes && !expected) return Object.keys(flat).length > 0;
    if (!changes || !expected || Object.keys(flat).length) return false;
    const keys = Object.keys(changes);
    return (
      keys.length > 0 &&
      keys.length === Object.keys(expected).length &&
      keys.every((key) => Object.hasOwn(expected, key))
    );
  }, "Send project fields or matching nonempty changes and expected objects")
  .openapi({
    oneOf: [
      {
        properties: { changes: {}, expected: {} },
        required: ["changes", "expected"],
        not: {
          anyOf: Object.keys(projectUpdateFields.shape).map((key) => ({
            properties: { [key]: {} },
            required: [key],
          })),
        },
      },
      {
        anyOf: Object.keys(projectUpdateFields.shape).map((key) => ({
          properties: { [key]: {} },
          required: [key],
        })),
        not: {
          anyOf: [
            { properties: { changes: {} }, required: ["changes"] },
            { properties: { expected: {} }, required: ["expected"] },
          ],
        },
      },
    ],
  });

export const updateProjectOwnershipBody = z
  .object({
    parentId: nulSafeId.nullable().optional().openapi({
      description:
        "PR-1: the parent project (same workspace, depth at most 4), or null for a root project. Omit to leave unchanged.",
    }),
    ownerTeamId: nulSafeId
      .nullable()
      .optional()
      .openapi({
        description:
          "TM-4: the team whose active members reach this project (reach only, never a capability). " +
          "Must be a team of the project's workspace; null clears it. Omit to leave unchanged.",
      }),
  })
  .refine(
    (body) => body.parentId !== undefined || body.ownerTeamId !== undefined,
    { message: "parentId or ownerTeamId is required" },
  );

export const createProjectStateBody = z.object({
  stateTemplateId: nulSafeId.openapi({
    description:
      "The workspace state template this concrete project state maps to (PR-17).",
  }),
});

export const projectStateParam = z.object({
  projectId: z.string(),
  stateId: nulSafeId,
});

export const updateProjectStateBody = z
  .object({
    position: z.number().int().min(0).max(1000).optional().openapi({
      description: "New zero-based position among the project's active states.",
    }),
    isDefault: z.literal(true).optional().openapi({
      description:
        "Make this the project's default state for new work items (WI-4). The previous default is cleared; a default cannot be unset, only replaced.",
    }),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: "at least one field must be supplied",
  });

const healthValue = z.enum(["red", "amber", "green"]).nullable();
const projectHealthFields = z.strictObject({ health: healthValue });
export const updateProjectHealthBody = z
  .object({
    health: healthValue.optional(),
    changes: projectHealthFields.optional(),
    expected: projectHealthFields.optional(),
  })
  .refine(
    ({ health, changes, expected }) =>
      changes || expected
        ? !!changes && !!expected && health === undefined
        : health !== undefined,
    "send health or send both changes and expected",
  )
  .openapi({
    oneOf: [
      {
        properties: { changes: {}, expected: {} },
        required: ["changes", "expected"],
        not: { properties: { health: {} }, required: ["health"] },
      },
      {
        properties: { health: {} },
        required: ["health"],
        not: {
          anyOf: [
            { properties: { changes: {} }, required: ["changes"] },
            { properties: { expected: {} }, required: ["expected"] },
          ],
        },
      },
    ],
  });

export const reorderProjectsBody = z.object({
  // Positions express a relative order only; the controller renumbers the
  // workspace to 0..n-1, so the values just have to be sane.
  projects: z
    .array(z.object({ id: z.string(), position: z.number().int().min(0) }))
    .min(1),
});
