import type { ResolvedIdentity } from "@taskdesk/permissions";
import { eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  appendPersonalNotificationAudit,
  type NotificationCategory,
  notifyPersonalNotificationAuditFailure,
  type PersonalNotificationAudit,
} from "../audit/notification-settings";
import db from "../database";
import { personTable } from "../database/schema";
import { z } from "../openapi";
import { resolveIdentity } from "../permissions/resolve-identity";
import {
  CANONICAL_EMAIL_EVENT_KIND_LIST,
  CANONICAL_EMAIL_EVENT_KINDS,
  IMMEDIATE_ONLY_EMAIL_EVENT_KINDS,
} from "./email-event-contract";
import { readStoredPreferenceHandoff } from "./preference-handoff.repository";
import {
  type PreferenceSelector,
  preferenceSelectorSchema,
} from "./preference-link";
import { preferenceSelectorCurrentlyReachable } from "./preference-scope.repository";
import { defaultExternalPreference } from "./preferences";

/**
 * Staff global email preferences the settings screen edits. `report.export_ready` (RP-10,
 * P5-R3-02) is the "export ready" email: it is sent at once or not at all, so it has no digest.
 */
const CANONICAL_EVENT_KINDS = [
  "work_item.mentioned",
  "work_item.commented",
  "automation.notification_sent",
  "report.export_ready",
] as const;
type CanonicalEventKind = (typeof CANONICAL_EVENT_KINDS)[number];
/** Whether a kind's email is sent when the person has stored no preference for it. */
export const canonicalEmailDefaultEnabled = (eventKind: string): boolean =>
  defaultExternalPreference(eventKind, "notify.email").enabled;
const canonicalPreferenceBaseSchema = z
  .object({
    eventKind: z.enum(CANONICAL_EVENT_KINDS),
    channel: z.literal("notify.email"),
    scope: z.literal("global"),
    scopeId: z.null(),
    enabled: z.boolean(),
    digest: z.enum(["off", "hourly", "daily"]),
  })
  .strict();
const validateDigestCadence = (value: {
  eventKind: string;
  digest: string;
  enabled: boolean;
}) =>
  !IMMEDIATE_ONLY_EMAIL_EVENT_KINDS.has(value.eventKind) ||
  value.digest === "off";
/**
 * Exact email preference writes. The legacy response surface above remains global-only for
 * backward compatibility with the current settings screen; writes may target the exact scope
 * carried by a signed email handoff. Broadening this schema is additive for existing clients:
 * every previously valid global write keeps the same shape and semantics.
 */
const canonicalPreferenceWriteObjectSchema = z
  .object({
    eventKind: z.enum(CANONICAL_EMAIL_EVENT_KIND_LIST),
    channel: z.literal("notify.email"),
    scope: z.enum(["global", "workspace", "project"]),
    scopeId: z.string().nullable(),
    enabled: z.boolean(),
    digest: z.enum(["off", "hourly", "daily"]),
    /** Explicit opt-in to the verified email-link handoff; ambient cookies are ignored otherwise. */
    useHandoff: z.boolean().optional(),
  })
  .strict();
export const canonicalPreferenceWriteSchema =
  canonicalPreferenceWriteObjectSchema.superRefine((value, ctx) => {
    if (value.scope === "global") {
      if (value.scopeId !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["scopeId"],
          message: "Global email preferences must use null scopeId",
        });
      }
      if (!CANONICAL_EMAIL_EVENT_KINDS.has(value.eventKind)) {
        ctx.addIssue({
          code: "custom",
          path: ["eventKind"],
          message: "Unknown email preference",
        });
      }
    } else {
      if (
        value.scopeId === null ||
        value.scopeId.length < 1 ||
        value.scopeId.length > 128
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["scopeId"],
          message: "Scoped email preferences require scopeId",
        });
      }
      if (!CANONICAL_EMAIL_EVENT_KINDS.has(value.eventKind)) {
        ctx.addIssue({
          code: "custom",
          path: ["eventKind"],
          message: "Unknown email preference",
        });
      }
    }
    if (!validateDigestCadence(value)) {
      ctx.addIssue({
        code: "custom",
        path: ["digest"],
        message: "Immediate events are sent immediately and cannot be digested",
      });
    }
  });
export const canonicalPreferenceResponseSchema = canonicalPreferenceBaseSchema
  .extend({
    source: z.enum(["default", "global"]),
  })
  .refine(validateDigestCadence, {
    message:
      "Direct mentions and export-ready emails are sent immediately and cannot be digested",
  });
export type CanonicalPreferenceWrite = z.infer<
  typeof canonicalPreferenceWriteSchema
>;
async function staffIdentity(userId: string): Promise<ResolvedIdentity> {
  const identity = await resolveIdentity({ userId, credential: "session" });
  if (identity?.side !== "staff")
    throw new HTTPException(403, { message: "Forbidden" });
  return identity;
}
async function staffPersonId(userId: string): Promise<string> {
  return (await staffIdentity(userId)).personId;
}
export async function getCanonicalPreferences(userId: string) {
  const personId = await staffPersonId(userId);
  const result =
    await db.execute(sql`SELECT event_kind AS "eventKind", enabled, digest
    FROM notification_preference
    WHERE person_id = ${personId}
      AND event_kind IN ('work_item.mentioned', 'work_item.commented', 'automation.notification_sent', 'report.export_ready')
      AND channel = 'notify.email' AND scope = 'global' AND scope_id IS NULL`);
  const rows = result.rows as Array<{
    eventKind: CanonicalEventKind;
    enabled: boolean;
    digest: "off" | "hourly" | "daily";
  }>;
  const byKind = new Map(rows.map((row) => [row.eventKind, row]));
  return CANONICAL_EVENT_KINDS.map((eventKind) => {
    const row = byKind.get(eventKind);
    return {
      eventKind,
      channel: "notify.email" as const,
      scope: "global" as const,
      scopeId: null,
      // Mentions and export-ready emails default on; comments and team
      // notifications default off like the canonical event preference resolver.
      enabled: row?.enabled ?? canonicalEmailDefaultEnabled(eventKind),
      digest: IMMEDIATE_ONLY_EMAIL_EVENT_KINDS.has(eventKind)
        ? ("off" as const)
        : (row?.digest ?? "off"),
      source: row ? ("global" as const) : ("default" as const),
    };
  });
}
const ORDINARY_STAFF_GLOBAL_EVENT_KINDS: ReadonlySet<string> = new Set(
  CANONICAL_EVENT_KINDS,
);
function samePreferenceSelector(
  left: PreferenceSelector,
  right: PreferenceSelector,
): boolean {
  return (
    left.eventKind === right.eventKind &&
    left.channel === right.channel &&
    left.scope === right.scope &&
    left.scopeId === right.scopeId
  );
}

/**
 * Persist the exact signed selector target, never a substituted global row. This is the
 * scoped edit/unsubscribe primitive used by the canonical global writer and by the signed
 * handoff flow: event, channel, scope and scope id must match the selector, the digest must
 * be legal for the event, and the person must still reach a scoped workspace/project at the
 * write statement. Global rows remain the backward-compatible settings-surface shape.
 */
export async function saveExactEmailPreference(input: {
  identity: ResolvedIdentity;
  selector: PreferenceSelector;
  enabled: boolean;
  digest: "off" | "hourly" | "daily";
  audit?: PersonalNotificationAudit;
  handoff?: { handle: string; audience: "agent" | "customer" };
  useHandoff?: boolean;
  ordinaryGlobalEventKinds?: ReadonlySet<string>;
}) {
  const selector = preferenceSelectorSchema.parse(input.selector);
  if (
    selector.channel !== "notify.email" ||
    !CANONICAL_EMAIL_EVENT_KINDS.has(selector.eventKind)
  )
    throw new HTTPException(400, { message: "Unknown email preference" });
  if (
    IMMEDIATE_ONLY_EMAIL_EVENT_KINDS.has(selector.eventKind) &&
    input.digest !== "off"
  )
    throw new HTTPException(400, {
      message: "Immediate events cannot be digested",
    });
  if (
    input.handoff &&
    ((input.handoff.audience === "agent" && input.identity.side !== "staff") ||
      (input.handoff.audience === "customer" &&
        input.identity.side !== "customer"))
  )
    throw new HTTPException(403, { message: "Forbidden" });
  const personId = input.identity.personId;
  const failed = await db.transaction(async (tx) => {
    const [person] = await tx
      .select({ id: personTable.id })
      .from(personTable)
      .where(eq(personTable.id, personId))
      .for("update")
      .limit(1);
    if (!person) throw new HTTPException(404, { message: "Person not found" });
    const handoffSelector = input.useHandoff
      ? input.handoff
        ? await readStoredPreferenceHandoff(
            input.handoff.handle,
            input.handoff.audience,
            input.identity,
            tx,
          )
        : null
      : null;
    if (input.useHandoff) {
      if (!handoffSelector)
        throw new HTTPException(403, { message: "Preference link is invalid" });
      if (!samePreferenceSelector(handoffSelector, selector))
        throw new HTTPException(403, {
          message: "Preference selector does not match the email link",
        });
    } else if (
      selector.scope !== "global" ||
      (input.ordinaryGlobalEventKinds &&
        !input.ordinaryGlobalEventKinds.has(selector.eventKind))
    )
      throw new HTTPException(400, {
        message: "Preference scope requires a verified email link",
      });
    if (
      !(await preferenceSelectorCurrentlyReachable(
        input.identity,
        selector,
        tx,
      ))
    )
      throw new HTTPException(404, { message: "Preference scope not found" });
    const prior =
      await tx.execute(sql`SELECT enabled, digest FROM notification_preference
      WHERE person_id = ${personId} AND event_kind = ${selector.eventKind}
      AND channel = 'notify.email' AND scope = ${selector.scope}
      AND scope_id IS NOT DISTINCT FROM ${selector.scopeId}`);
    const previous = prior.rows[0] as
      | { enabled: boolean; digest: string }
      | undefined;
    const categories: NotificationCategory[] = [];
    if (
      (previous?.enabled ??
        canonicalEmailDefaultEnabled(selector.eventKind)) !== input.enabled
    )
      categories.push("delivery");
    if ((previous?.digest ?? "off") !== input.digest) categories.push("digest");
    await tx.execute(sql`INSERT INTO notification_preference
      (person_id, scope, scope_id, channel, event_kind, enabled, digest)
      VALUES (${personId}, ${selector.scope}, ${selector.scopeId}, 'notify.email', ${selector.eventKind}, ${input.enabled}, ${input.digest})
      ON CONFLICT (person_id, scope, scope_id, channel, event_kind) DO UPDATE SET enabled = EXCLUDED.enabled, digest = EXCLUDED.digest`);
    return appendPersonalNotificationAudit(tx, input.audit, categories);
  });
  await notifyPersonalNotificationAuditFailure(failed);
}

export async function saveCanonicalPreference(
  userId: string,
  input: CanonicalPreferenceWrite,
  audit?: PersonalNotificationAudit,
  handoff?: { handle: string; audience: "agent" },
) {
  const identity = await staffIdentity(userId);
  const value = canonicalPreferenceWriteSchema.parse(input);
  await saveExactEmailPreference({
    identity,
    selector: {
      eventKind: value.eventKind,
      channel: value.channel,
      scope: value.scope,
      scopeId: value.scopeId,
    },
    enabled: value.enabled,
    digest: value.digest,
    ordinaryGlobalEventKinds: ORDINARY_STAFF_GLOBAL_EVENT_KINDS,
    useHandoff: value.useHandoff === true,
    ...(audit ? { audit } : {}),
    ...(value.useHandoff === true && handoff ? { handoff } : {}),
  });
}
