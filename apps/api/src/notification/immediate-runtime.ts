import { sendNotificationEmail } from "@taskdesk/email";
import { sql } from "drizzle-orm";
import { getConfiguredAgentOrigin, getConfiguredCustomerOrigin } from "../auth";
import db from "../database";
import type { ClaimedNotificationDelivery } from "../database/repositories/notification-delivery.repository";
import type { DbTransaction } from "../events/outbox";
import { z } from "../openapi";
import { evaluateCurrentNotificationReachAndPreference } from "./current-eligibility";
import { NotificationProviderOutcomeAmbiguous } from "./delivery-errors";
import {
  isImmediateEmailResourceEvent,
  isInAppOnlyResourceEvent,
  NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS,
} from "./email-event-contract";
import { configuredMentionChannels } from "./fanout.repository";
import { notificationDeliveryCreatedBefore } from "./immediate-runtime.repository";
import { legacyTaskNotificationRuntime } from "./legacy-task-runtime";
import type {
  NotificationEligibility,
  NotificationOutboxRuntime,
} from "./outbox-drain";
import {
  type PreferenceSelector,
  signNotificationPreferenceLink,
} from "./preference-link";
import { resolveNotificationPreference } from "./preferences";
import { parseStrictIso8601Instant } from "./strict-instant";

async function emailDestination(tx: DbTransaction, personId: string) {
  const result =
    await tx.execute(sql`SELECT u.email, u.locale, p.side FROM person p JOIN "user" u ON u.id = p.user_id
    WHERE p.id = ${personId} AND p.active`);
  const row = result.rows[0] as
    | { email: string; locale: string | null; side: "staff" | "customer" }
    | undefined;
  return row && z.email().safeParse(row.email).success ? row : null;
}
const INVALID_CUTOFF_WARNING =
  "TASKDESK_IMMEDIATE_EMAIL_CUTOFF_AT is invalid; historical immediate-email cutoff disabled";
const invalidCutoffWarnings = new Set<string>();

/**
 * Optional rollout activation boundary for the pre-fix immediate-email backlog. The value
 * must be an ISO-8601 instant with an explicit zone (`Z` or `±HH:MM`). Without a valid
 * value the fence is disabled: process start is deliberately never substituted, because a
 * replacement worker must not treat valid post-rollout deferred mail as historical.
 */
export function immediateEmailCutoffAt(
  env: NodeJS.ProcessEnv = process.env,
): Date | null {
  const configured = env.TASKDESK_IMMEDIATE_EMAIL_CUTOFF_AT;
  if (!configured) return null;
  const parsed = parseStrictIso8601Instant(configured);
  if (!parsed) {
    if (!invalidCutoffWarnings.has(configured)) {
      invalidCutoffWarnings.add(configured);
      console.warn(INVALID_CUTOFF_WARNING);
    }
    return null;
  }
  return parsed;
}

async function isHistoricalImmediateEmailDelivery(
  tx: DbTransaction,
  delivery: ClaimedNotificationDelivery,
): Promise<boolean> {
  const cutoff = immediateEmailCutoffAt();
  if (!cutoff) return false;
  return notificationDeliveryCreatedBefore(tx, delivery.id, cutoff);
}

async function current(
  tx: DbTransaction,
  delivery: ClaimedNotificationDelivery,
): Promise<NotificationEligibility> {
  if (delivery.channel !== "notify.email")
    return { kind: "suppress", reason: "unsupported_immediate_channel" };
  if (
    delivery.resourceType &&
    isInAppOnlyResourceEvent(delivery.resourceType, delivery.eventKind)
  )
    return { kind: "suppress", reason: "in_app_only_event" };
  if (
    !delivery.resourceType ||
    !isImmediateEmailResourceEvent(delivery.resourceType, delivery.eventKind)
  )
    return { kind: "suppress", reason: "unsupported_immediate_email_event" };
  if (
    NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS.has(delivery.eventKind) &&
    (await isHistoricalImmediateEmailDelivery(tx, delivery))
  )
    return {
      kind: "defer",
      until: new Date(Date.now() + 60_000),
      reason: "historical_backlog_held",
    };
  if (!(await configuredMentionChannels(tx)).includes("notify.email"))
    return {
      kind: "defer",
      until: new Date(Date.now() + 60_000),
      reason: "provider_unavailable",
    };
  const eligibility = await evaluateCurrentNotificationReachAndPreference(
    tx,
    delivery,
  );
  if (
    eligibility.kind === "quiet_hours_unresolved" ||
    eligibility.kind === "destination_unresolved"
  )
    return { kind: "unresolved", reason: eligibility.kind };
  if (eligibility.kind !== "eligible") return eligibility;
  const destination = await emailDestination(tx, delivery.recipientPersonId);
  if (!destination)
    return { kind: "unresolved", reason: "destination_unresolved" };
  if (
    destination.side !==
    (eligibility.projection.audience === "agent" ? "staff" : "customer")
  )
    return { kind: "unresolved", reason: "destination_unresolved" };
  return eligibility;
}
async function selector(
  tx: DbTransaction,
  delivery: ClaimedNotificationDelivery,
): Promise<PreferenceSelector> {
  const envelope =
    typeof delivery.payload === "string"
      ? JSON.parse(delivery.payload)
      : delivery.payload;
  const projectId =
    (envelope as { scope: { projectId?: string } }).scope.projectId ?? null;
  const preference = await resolveNotificationPreference(tx, {
    personId: delivery.recipientPersonId,
    workspaceId: delivery.workspaceId,
    projectId,
    eventKind: delivery.eventKind,
    channel: delivery.channel,
  });
  const scope =
    preference.source === "project"
      ? "project"
      : preference.source === "workspace"
        ? "workspace"
        : "global";
  return {
    eventKind: delivery.eventKind,
    channel: delivery.channel,
    scope,
    scopeId:
      scope === "project"
        ? projectId
        : scope === "workspace"
          ? delivery.workspaceId
          : null,
  };
}
/** Immediate staff comment email, including urgent mentions and comments set to no digest. */
export function immediateNotificationRuntime(
  send = sendNotificationEmail,
): NotificationOutboxRuntime {
  const canonicalRuntime: NotificationOutboxRuntime = {
    evaluateCurrentEligibility: current,
    send: async (_channel, projection, options) => {
      const context = await db.transaction(async (tx) => {
        const eligibility = await current(tx, options.delivery);
        if (eligibility.kind !== "eligible")
          throw new Error("Notification eligibility changed");
        const destination = await emailDestination(
          tx,
          options.delivery.recipientPersonId,
        );
        if (!destination)
          throw new Error("Notification destination unavailable");
        return {
          destination,
          selector: await selector(tx, options.delivery),
          projection: eligibility.projection,
        };
      });
      if (options.signal.aborted)
        throw new Error("Notification attempt cancelled");
      const audience = context.projection.audience;
      if (audience !== "agent" && audience !== "customer")
        throw new Error("Notification audience unavailable");
      const expectedSide = audience === "agent" ? "staff" : "customer";
      if (context.destination.side !== expectedSide)
        throw new Error("Notification recipient side changed");
      const origin =
        audience === "agent"
          ? getConfiguredAgentOrigin()
          : getConfiguredCustomerOrigin();
      const preferencePath =
        audience === "agent"
          ? "/dashboard/settings/account/notifications"
          : "/account";
      const token = signNotificationPreferenceLink({
        audience,
        recipientPersonId: options.delivery.recipientPersonId,
        selector: context.selector,
      });
      const result = await send(
        context.destination.email,
        projection.title,
        {
          title: context.projection.title,
          message: context.projection.body,
          actionUrl: new URL(context.projection.url, origin).href,
          preferenceUrl: `${origin}${preferencePath}#preference_token=${token}`,
          locale: context.destination.locale,
        },
        {
          signal: options.signal,
          deadlineMs: 25_000,
          idempotencyKey: options.idempotencyKey,
          authorize: () =>
            db.transaction(async (tx) => {
              if (options.signal.aborted) return false;
              const eligibility = await current(tx, options.delivery);
              const destination = await emailDestination(
                tx,
                options.delivery.recipientPersonId,
              );
              return (
                eligibility.kind === "eligible" &&
                destination?.email === context.destination.email &&
                eligibility.projection.url === context.projection.url &&
                eligibility.projection.title === context.projection.title &&
                eligibility.projection.body === context.projection.body &&
                JSON.stringify(await selector(tx, options.delivery)) ===
                  JSON.stringify(context.selector)
              );
            }),
        },
      ).catch((error: unknown) => {
        if (
          error &&
          typeof error === "object" &&
          "ambiguous" in error &&
          error.ambiguous === true
        )
          throw new NotificationProviderOutcomeAmbiguous();
        throw error;
      });
      if (!result.success) throw new Error("Notification provider unavailable");
    },
  };
  const legacyRuntime = legacyTaskNotificationRuntime();
  return {
    evaluateCurrentEligibility: (tx, delivery) =>
      delivery.resourceType === "task"
        ? legacyRuntime.evaluateCurrentEligibility(tx, delivery)
        : canonicalRuntime.evaluateCurrentEligibility(tx, delivery),
    send: (channel, projection, options) =>
      options.delivery.resourceType === "task"
        ? legacyRuntime.send(channel, projection, options)
        : canonicalRuntime.send(channel, projection, options),
  };
}
