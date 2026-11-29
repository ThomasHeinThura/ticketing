import type { DbTransaction, DomainEventEnvelope } from "../events/outbox";
import { resolveIdentity } from "../permissions/resolve-identity";
import {
  projectAncestryFor,
  projectOwnerTeamFor,
} from "../utils/project-ancestry";
import type { NotificationRecipientCandidate } from "./fanout";
import { configuredMentionChannels } from "./fanout.repository";
import { canReadNativeInboxCandidate } from "./native-inbox-reach";
import {
  findCurrentNotificationResource,
  findNotificationPerson,
  findWorkItemAssigneeId,
} from "./repository";

/**
 * #1294 `work_item.due_soon` / `work_item.overdue`: the current assignee, only while they can
 * still read the item (same identity and reach evaluators as the inbox read).
 */
export async function resolveWorkItemReminderRecipients(
  tx: DbTransaction,
  event: DomainEventEnvelope<Record<string, unknown>>,
): Promise<readonly NotificationRecipientCandidate[]> {
  if (event.kind !== "work_item.due_soon" && event.kind !== "work_item.overdue")
    return [];
  const kind = event.kind;
  const workItemId = String(event.payload.workItemId ?? "");
  const key = String(event.payload.key ?? "");
  if (!workItemId || !key) return [];
  const assigneeId = await findWorkItemAssigneeId(tx, workItemId);
  if (!assigneeId) return [];
  const person = await findNotificationPerson(tx, assigneeId);
  if (!person?.active || !person.userId) return [];
  const identity = await resolveIdentity(
    { userId: person.userId, credential: "session" },
    tx,
  );
  if (!identity || identity.personId !== assigneeId) return [];
  const resource = await findCurrentNotificationResource(tx, {
    resourceType: "work_item",
    resourceId: workItemId,
    eventKind: kind,
    canonicalWorkItem: { id: workItemId, key },
  });
  if (
    !resource ||
    !canReadNativeInboxCandidate(
      identity,
      {
        userId: person.userId,
        personId: assigneeId,
        resourceType: "work_item",
        resourceId: workItemId,
        kind,
      },
      resource,
      await projectAncestryFor(
        tx,
        identity,
        resource.workspaceId,
        resource.projectId ?? "",
      ),
      await projectOwnerTeamFor(
        tx,
        identity,
        resource.workspaceId,
        resource.projectId ?? "",
      ),
    )
  )
    return [];
  return [
    {
      personId: assigneeId,
      resourceType: "work_item",
      resourceId: workItemId,
      title:
        kind === "work_item.overdue"
          ? "Work item overdue"
          : "Work item due soon",
      body:
        kind === "work_item.overdue"
          ? `${key} is past its due date.`
          : `${key} is due soon.`,
      channels: await configuredMentionChannels(tx),
    },
  ];
}
