import { PORTAL_PRIORITIES } from "../intake/portal-priority";
import { PORTAL_CUSTOMER_STATUSES } from "../intake/portal-status";
import { z } from "../openapi";

/** The most cards one board column carries per page; a cursor loads the rest. */
export const PORTAL_WORK_BOARD_COLUMN_LIMIT = 25;
export const PORTAL_WORK_PAGE_DEFAULT = 25;
export const PORTAL_WORK_PAGE_MAX = 100;

const statusEnum = z.enum(PORTAL_CUSTOMER_STATUSES);

/**
 * The Work tab query. Every field is validated here so a malformed value is a 400, never a 500:
 * an out of range or non numeric `limit`, an unknown `status`, a search text with a NUL byte.
 */
export const portalWorkQuerySchema = z.object({
  view: z.enum(["list", "board"]).default("list"),
  cursor: z.string().max(2048).optional(),
  status: statusEnum.optional(),
  q: z
    .string()
    .trim()
    .max(200)
    .refine((value) => !value.includes("\u0000"), {
      message: "Invalid search text",
    })
    .optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/u)
    .transform(Number)
    .refine((value) => value >= 1 && value <= PORTAL_WORK_PAGE_MAX, {
      message: `limit must be between 1 and ${PORTAL_WORK_PAGE_MAX}`,
    })
    .optional(),
});
export type PortalWorkQuery = z.infer<typeof portalWorkQuerySchema>;

/**
 * One card, field by field. Never: assignee, internal comments, time, rates, SLA policy, status
 * note, labels, internal state names or staff emails (`CP-3`, `CP-4`). Parsing through this
 * schema is what keeps a future column on the case row from leaking into the portal.
 */
export const portalWorkCardSchema = z
  .object({
    ref: z.string().openapi({
      description:
        "The canonical reference for the source: `SUB-n` for a submission, the work item key for a direct item.",
    }),
    source: z.enum(["submission", "direct"]).openapi({
      description:
        "`submission` cards open the submission page; `direct` cards open `/requests/{ref}`.",
    }),
    title: z.string(),
    status: statusEnum,
    priority: z.enum(PORTAL_PRIORITIES).nullable(),
    typeName: z.string(),
    startDate: z.string().datetime().nullable(),
    dueDate: z.string().datetime().nullable(),
    updatedAt: z.string().datetime(),
    createdBy: z.object({ name: z.string().nullable(), isYou: z.boolean() }),
    raisedBySupport: z.boolean().openapi({
      description:
        "No customer raised it: the portal reads it as the support team's.",
    }),
  })
  .openapi("PortalWorkCard");
export type PortalWorkCard = z.infer<typeof portalWorkCardSchema>;

const listSchema = z.object({
  view: z.literal("list"),
  items: z.array(portalWorkCardSchema),
  nextCursor: z.string().nullable(),
});

const boardColumnSchema = z.object({
  status: statusEnum,
  count: z.number().int(),
  items: z.array(portalWorkCardSchema),
  nextCursor: z.string().nullable(),
});

const boardSchema = z.object({
  view: z.literal("board"),
  columns: z.array(boardColumnSchema),
});

export const portalWorkResponseSchema = z
  .discriminatedUnion("view", [listSchema, boardSchema])
  .openapi("PortalWork");
export type PortalWorkResponse = z.infer<typeof portalWorkResponseSchema>;
