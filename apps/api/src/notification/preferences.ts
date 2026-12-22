import type { DbTransaction } from "../events/outbox";
import {
  CANONICAL_EMAIL_EVENT_KINDS,
  DEFAULT_ENABLED_EMAIL_EVENT_KINDS,
} from "./email-event-contract";
import { findMostSpecificPreferenceRow } from "./fanout.repository";

export type NotificationCadence = "off" | "hourly" | "daily";
export type EffectiveNotificationPreference = {
  enabled: boolean;
  digest: NotificationCadence;
  source: "project" | "workspace" | "global" | "default" | "in_app";
};

export function defaultExternalPreference(
  eventKind: string,
  channel: string,
): EffectiveNotificationPreference {
  if (channel === "in_app")
    return { enabled: true, digest: "off", source: "in_app" };
  if (channel !== "notify.email")
    return { enabled: false, digest: "off", source: "default" };
  // Unknown notify.email kinds fail closed; only registered canonical email kinds can
  // default on. This keeps producer/matrix parity explicit instead of treating every
  // future event as a mail event by accident.
  const enabled =
    CANONICAL_EMAIL_EVENT_KINDS.has(eventKind) &&
    DEFAULT_ENABLED_EMAIL_EVENT_KINDS.has(eventKind);
  return { enabled, digest: "off", source: "default" };
}

/** Resolve the event-time preference, most-specific scope first, per NO-1/NO-5. */
export async function resolveNotificationPreference(
  tx: DbTransaction,
  input: {
    personId: string;
    workspaceId: string;
    projectId: string | null;
    eventKind: string;
    channel: string;
  },
): Promise<EffectiveNotificationPreference> {
  if (input.channel === "in_app")
    return defaultExternalPreference(input.eventKind, input.channel);
  const selected = await findMostSpecificPreferenceRow(tx, input);
  if (!selected)
    return defaultExternalPreference(input.eventKind, input.channel);
  return {
    enabled: selected.enabled,
    digest: selected.digest,
    source: selected.scope,
  };
}
