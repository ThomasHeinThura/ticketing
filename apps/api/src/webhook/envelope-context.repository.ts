import { and, eq, inArray, or } from "drizzle-orm";
import db from "../database";
import {
  personTable,
  projectTable,
  stateTable,
  stateTemplateTable,
  userTable,
  workItemTable,
  workspaceTable,
  workspaceUserTable,
} from "../database/schema";
import {
  type EnvelopeContext,
  type EnvelopeTransitionStatesContext,
  type EnvelopeWorkItemContext,
  isPlaceholderActorName,
  pickSafeWebhookDisplayName,
  type WebhookEnvelopeContextInput,
} from "./envelope";

async function loadWorkItemContext(
  input: WebhookEnvelopeContextInput,
): Promise<EnvelopeWorkItemContext | null> {
  const isWorkItemFamily =
    input.kind.startsWith("work_item.") || input.kind.startsWith("sla.");
  if (!isWorkItemFamily || input.workItemKey === null) return null;

  const [row] = await db
    .select({
      key: workItemTable.key,
      title: workItemTable.title,
      priority: workItemTable.priority,
      stateName: stateTemplateTable.name,
      assigneePersonDisplayName: personTable.displayName,
      assigneeUserName: userTable.name,
      assigneeIsWorkspaceMember: workspaceUserTable.id,
    })
    .from(workItemTable)
    .leftJoin(
      stateTable,
      and(
        eq(workItemTable.stateId, stateTable.id),
        eq(stateTable.projectId, workItemTable.projectId),
      ),
    )
    .leftJoin(
      stateTemplateTable,
      and(
        eq(stateTable.stateTemplateId, stateTemplateTable.id),
        // #314: never read a state template name across workspace boundaries.
        eq(stateTemplateTable.workspaceId, workItemTable.workspaceId),
      ),
    )
    .leftJoin(
      personTable,
      and(
        eq(workItemTable.assigneeId, personTable.id),
        eq(personTable.side, "staff"),
        eq(personTable.active, true),
      ),
    )
    .leftJoin(userTable, eq(personTable.userId, userTable.id))
    .leftJoin(
      workspaceUserTable,
      and(
        eq(workspaceUserTable.userId, personTable.userId),
        eq(workspaceUserTable.workspaceId, workItemTable.workspaceId),
      ),
    )
    .where(
      and(
        eq(workItemTable.key, input.workItemKey),
        eq(workItemTable.workspaceId, input.workspaceId),
        ...(input.projectId
          ? [eq(workItemTable.projectId, input.projectId)]
          : []),
      ),
    )
    .limit(1);

  if (!row) return null;
  return {
    key: row.key,
    title: row.title,
    priority: row.priority ?? null,
    stateName: row.stateName ?? null,
    // #320 S3: only disclose the assignee's name when they hold a membership in this workspace.
    assigneeName: row.assigneeIsWorkspaceMember
      ? pickSafeWebhookDisplayName(
          row.assigneePersonDisplayName,
          row.assigneeUserName,
        )
      : null,
  };
}

async function loadProjectContext(
  workspaceId: string,
  projectId: string | null,
): Promise<{
  project: { key: string; name: string } | null;
  organisationId: string | null;
}> {
  if (!projectId) return { project: null, organisationId: null };
  const [row] = await db
    .select({
      key: projectTable.slug,
      name: projectTable.name,
      organisationId: projectTable.organisationId,
    })
    .from(projectTable)
    .where(
      and(
        eq(projectTable.id, projectId),
        eq(projectTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  if (!row) return { project: null, organisationId: null };
  return {
    project: { key: row.key, name: row.name },
    organisationId: row.organisationId ?? null,
  };
}

async function loadTransitionStatesContext(
  input: WebhookEnvelopeContextInput,
): Promise<EnvelopeTransitionStatesContext | null> {
  if (
    input.kind !== "work_item.transitioned" ||
    !input.projectId ||
    (input.fromStateId === null && input.toStateId === null)
  ) {
    return null;
  }
  const stateIds = [
    ...new Set(
      [input.fromStateId, input.toStateId].filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ];
  if (stateIds.length === 0) return null;

  const rows = await db
    .select({
      id: stateTable.id,
      name: stateTemplateTable.name,
    })
    .from(stateTable)
    .innerJoin(
      stateTemplateTable,
      and(
        eq(stateTable.stateTemplateId, stateTemplateTable.id),
        eq(stateTemplateTable.workspaceId, input.workspaceId),
      ),
    )
    .where(
      and(
        eq(stateTable.projectId, input.projectId),
        inArray(stateTable.id, stateIds),
      ),
    );
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return {
    fromStateName: input.fromStateId
      ? (names.get(input.fromStateId) ?? null)
      : null,
    toStateName: input.toStateId ? (names.get(input.toStateId) ?? null) : null,
  };
}

async function loadScopedActorName(
  input: WebhookEnvelopeContextInput,
  projectOrganisationId: string | null,
): Promise<string | null> {
  if (
    (input.actor.type !== "person" && input.actor.type !== "api_key") ||
    !isPlaceholderActorName(input.actor.name) ||
    typeof input.actor.id !== "string"
  ) {
    return null;
  }
  const actorId = input.actor.id.trim();
  if (actorId.length === 0) return null;

  const rows = await db
    .select({
      personDisplayName: personTable.displayName,
      userName: userTable.name,
      side: personTable.side,
      organisationId: personTable.organisationId,
      userRole: userTable.role,
      workspaceMemberId: workspaceUserTable.id,
      workspaceOrganisationId: workspaceTable.organisationId,
    })
    .from(personTable)
    .leftJoin(userTable, eq(userTable.id, personTable.userId))
    .leftJoin(workspaceTable, eq(workspaceTable.id, input.workspaceId))
    .leftJoin(
      workspaceUserTable,
      and(
        eq(workspaceUserTable.userId, personTable.userId),
        eq(workspaceUserTable.workspaceId, input.workspaceId),
      ),
    )
    .where(or(eq(personTable.userId, actorId), eq(personTable.id, actorId)))
    .limit(2);

  if (rows.length !== 1) return null;
  const row = rows[0];
  if (!row) return null;

  const authorized =
    (row.side === "staff" &&
      (row.workspaceMemberId !== null ||
        (row.userRole === "admin" &&
          row.workspaceOrganisationId !== null &&
          row.organisationId === row.workspaceOrganisationId))) ||
    (row.side === "customer" &&
      projectOrganisationId !== null &&
      row.organisationId === projectOrganisationId);

  const displayName = pickSafeWebhookDisplayName(
    row.personDisplayName,
    row.userName,
  );
  return authorized ? displayName : null;
}

/**
 * Loads tenant-scoped display fields (`workItem`, `project`, `transitionStates`, `actorName`)
 * needed to project a webhook body without leaking names across workspace or organisation boundaries.
 */
export async function loadWebhookEnvelopeContext(
  input: WebhookEnvelopeContextInput,
): Promise<EnvelopeContext> {
  const { project, organisationId: projectOrganisationId } =
    await loadProjectContext(input.workspaceId, input.projectId);
  const [workItem, transitionStates, actorName] = await Promise.all([
    loadWorkItemContext(input),
    loadTransitionStatesContext(input),
    loadScopedActorName(input, projectOrganisationId),
  ]);
  return {
    instance: input.instance,
    workItem,
    project,
    actorName,
    transitionStates,
  };
}
