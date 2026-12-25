import { QUIET_HOURS_HOLD_KEY } from "../../notification-preferences/delivery.repository";
import type { AuthenticatedApiKey } from "../../permissions/resolve-request-identity";
import type { MaterializedNotificationRow } from "../inbox.repository";
import {
  listVisibleNotificationRows,
  resolvePrerequisiteProjectKeys,
} from "../inbox.repository";
import {
  resolveNotificationDeepLinks,
  resolveNotificationSubmissionRefs,
  resolveNotificationWorkItemKeys,
} from "../links";

export async function enrichVisibleNotifications(
  rows: ReadonlyArray<{
    notification: MaterializedNotificationRow;
    projectId: string | null;
    workspaceId: string | null;
  }>,
) {
  // Deep links are an enhancement: if resolving them fails the inbox still lists.
  const notifications = rows.map(({ notification }) => notification);
  const workItemKeys = await resolveNotificationWorkItemKeys(
    notifications,
  ).catch(() => new Map<string, string>());
  const deepLinks = resolveNotificationDeepLinks(notifications);
  const submissionRefs = await resolveNotificationSubmissionRefs(
    notifications,
  ).catch(() => new Map<string, string>());
  const prerequisiteKeys = await resolvePrerequisiteProjectKeys(
    notifications,
  ).catch(() => new Map<string, string>());

  return rows.map(({ notification: base, projectId, workspaceId }) => {
    // `NO-14`: the owning work item's key (null when the resource has none), `kind` for the
    // inbox filters, and `readAt` so mark-unread round-trips.
    const { [QUIET_HOURS_HOLD_KEY]: _held, ...storedEventData } =
      base.eventData &&
      typeof base.eventData === "object" &&
      !Array.isArray(base.eventData)
        ? (base.eventData as Record<string, unknown>)
        : ({} as Record<string, unknown>);
    // A-09: the submission's triage reference, so a "Customer replied" row can open it.
    const submissionRef = submissionRefs.get(base.id);
    const projectKey = prerequisiteKeys.get(base.id);
    const visibleEventData = {
      ...storedEventData,
      ...(submissionRef ? { submissionRef } : {}),
      ...(projectKey ? { projectKey } : {}),
    };
    const notification = {
      ...base,
      eventData:
        submissionRef ||
        projectKey ||
        (base.eventData &&
          typeof base.eventData === "object" &&
          !Array.isArray(base.eventData))
          ? Object.keys(visibleEventData).length === 0
            ? null
            : visibleEventData
          : base.eventData,
      kind: base.kind ?? null,
      readAt: base.readAt ?? null,
      workItemKey: workItemKeys.get(base.id) ?? null,
      deepLink: deepLinks.get(base.id) ?? null,
    };
    if (!projectId && !workspaceId) {
      return notification;
    }

    const existing =
      notification.eventData &&
      typeof notification.eventData === "object" &&
      !Array.isArray(notification.eventData)
        ? (notification.eventData as Record<string, unknown>)
        : {};

    return {
      ...notification,
      eventData: {
        ...existing,
        projectId: projectId ?? existing.projectId ?? null,
        workspaceId: workspaceId ?? existing.workspaceId ?? null,
      },
    };
  });
}

async function getNotifications(
  userId: string,
  credentialCanReadTask: boolean,
  credential: {
    apiKey?: AuthenticatedApiKey;
    impersonatedBy?: string | null;
  } = {},
) {
  const rows = await listVisibleNotificationRows({
    userId,
    credentialCanReadTask,
    credential,
  });
  return enrichVisibleNotifications(rows);
}

export default getNotifications;
