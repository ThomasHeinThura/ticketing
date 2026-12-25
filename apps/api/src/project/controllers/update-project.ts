import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppendAuditLogInput } from "../../audit/audit-writer";
import db from "../../database";
import type { Transaction } from "../../database/executor";
import {
  projectSlugClaimTable,
  projectTable,
  workspaceTable,
} from "../../database/schema";
import { appendAuditSavepoint } from "../../events/audit-savepoint";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../../instance/observability/audit-failure-notifier";
import { ensureGeneralRequestTypes } from "../../intake/general-request-type.repository";
import type { IdempotentWriteReservation } from "../../middleware/idempotency";
import { completeIdempotentWrite } from "../../middleware/idempotency.repository";
import { isUniqueViolation } from "../../utils/is-unique-violation";
import { retryDatabaseDeadlock } from "../../utils/retry-database-deadlock";
import { resolveAssigneeEligibility } from "../../work-item/assignee-eligibility";
import { resolveProjectServiceCalendarId } from "../effective-settings";
import { lockPersonsInOrder } from "../members/roster.repository";
import {
  PROJECT_KEY_MESSAGE,
  PROJECT_KEY_PATTERN,
  type ProjectFieldEdit,
  type ProjectFieldPrecondition,
} from "../schema";
import { ProjectSlugTakenError } from "./create-project";

const GENERAL_FIELDS = [
  "name",
  "icon",
  "slug",
  "description",
  "kind",
  "supportLevel",
  "serviceCalendarId",
  "defaultCommentVisibility",
  "managerId",
  "startDate",
  "endDate",
  "defaultAssigneeId",
] as const;

export function changedProjectGeneralFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
) {
  return GENERAL_FIELDS.filter(
    (field) =>
      before[field] !== after[field] ||
      (field === "serviceCalendarId" &&
        before.serviceCalendarMode !== after.serviceCalendarMode),
  );
}

type ProjectEditArguments = [
  id: string,
  name: string | undefined,
  icon: string | undefined,
  slug: string | undefined,
  description: string | undefined,
  workspaceId: string,
  configuration: {
    kind?: "project" | "managed_service";
    supportLevel?: "L1" | "L2" | "L3" | null;
    serviceCalendarId?: string | null;
    serviceCalendarMode?: "inherit" | "override";
    defaultCommentVisibility?: "public" | "internal";
    managerId?: string | null;
    startDate?: string | null;
    endDate?: string | null;
    defaultAssigneeId?: string | null;
  },
  actor: Pick<
    AppendAuditLogInput,
    | "actorId"
    | "actorType"
    | "apiKeyId"
    | "impersonatorId"
    | "actorIp"
    | "userAgent"
    | "traceId"
  >,
];

async function writeProject(
  [
    id,
    name,
    icon,
    slug,
    description,
    workspaceId,
    configuration,
    actor,
  ]: ProjectEditArguments,
  expected?: ProjectFieldPrecondition,
  reservation?: IdempotentWriteReservation,
) {
  // #23's mandatory Opus security review of PR #261, F1's delta-confirmation (D1,
  // 2026-09-22): the claim check and the claim write for the NEW slug now have to commit
  // atomically with the rename itself, or a failure between them could leave the slug
  // permanently claimed by a project that never actually got it (or, worse, leave it
  // unclaimed after a rename that did succeed). Wrapped in a transaction for exactly that
  // reason -- `create-project.ts`'s own create path is the same shape.
  async function write(tx: Transaction, attempt?: IdempotentWriteReservation) {
    const [workspace] = await tx
      .select({
        id: workspaceTable.id,
        defaultServiceCalendarId: workspaceTable.defaultServiceCalendarId,
      })
      .from(workspaceTable)
      .where(eq(workspaceTable.id, workspaceId))
      .for("share")
      .limit(1);
    if (!workspace)
      throw new HTTPException(404, { message: "Project not found" });
    // Match workspace, person, and project lock order across membership writers.
    await lockPersonsInOrder(
      tx,
      [configuration.managerId, configuration.defaultAssigneeId].filter(
        (id): id is string => id != null,
      ),
      "key share",
    );
    const [existingProject] = await tx
      .select()
      .from(projectTable)
      .where(
        and(
          eq(projectTable.id, id),
          eq(projectTable.workspaceId, workspaceId),
          // #202: a soft-deleted project is gone for ordinary use during its 30-day
          // recovery window (#187, PR-16), so it cannot be renamed, re-iconed or
          // re-described while "deleted". Same exclusion `get-project.ts` applies.
          isNull(projectTable.deletedAt),
        ),
      )
      .for("update")
      .limit(1);

    if (!existingProject) {
      throw new HTTPException(404, {
        message:
          "Project doesn't exist or doesn't belong to the specified workspace",
      });
    }
    if (existingProject.archivedAt != null) {
      throw new HTTPException(409, { message: "Project is archived" });
    }
    if (
      expected &&
      (Object.keys(expected) as (keyof ProjectFieldPrecondition)[]).some(
        (field) => existingProject[field] !== expected[field],
      )
    ) {
      throw new HTTPException(409, {
        message:
          "Project fields changed. Read the current project before retrying.",
      });
    }
    const start =
      configuration.startDate === undefined
        ? existingProject.startDate
        : configuration.startDate;
    const end =
      configuration.endDate === undefined
        ? existingProject.endDate
        : configuration.endDate;
    if (start !== null && end !== null && end < start)
      throw new HTTPException(422, { message: "end_date_before_start_date" });

    for (const [field, message] of [
      ["managerId", "manager_must_be_active_project_member"],
      ["defaultAssigneeId", "default_assignee_must_be_active_project_member"],
    ] as const) {
      const requested = configuration[field];
      if (requested == null || requested === existingProject[field]) continue;
      const eligibility = await resolveAssigneeEligibility(tx, id, requested);
      if (!eligibility.eligible) throw new HTTPException(422, { message });
    }

    const effectiveServiceCalendarId = resolveProjectServiceCalendarId({
      mode: (configuration.serviceCalendarMode ??
        existingProject.serviceCalendarMode) as "inherit" | "override",
      overrideId:
        configuration.serviceCalendarId === undefined
          ? existingProject.serviceCalendarId
          : configuration.serviceCalendarId,
      workspaceDefaultId: workspace.defaultServiceCalendarId,
    });
    const nextKind =
      configuration.kind ??
      (existingProject.kind as "project" | "managed_service");
    const nextSupportLevel =
      configuration.supportLevel === undefined
        ? existingProject.supportLevel
        : configuration.supportLevel;
    if (
      nextKind === "managed_service" &&
      (!nextSupportLevel || !effectiveServiceCalendarId)
    )
      throw new HTTPException(422, {
        message:
          "PR-9: managed services require a support level and service calendar",
      });

    // A managed service runs continuously: refuse setting or changing an end date. Clearing it
    // and re-sending the stored value stay allowed, so existing data is never forced out.
    if (
      nextKind === "managed_service" &&
      configuration.endDate != null &&
      configuration.endDate !== existingProject.endDate
    )
      throw new HTTPException(422, {
        message: "managed_service_has_no_end_date",
      });

    // PR-13: only a CHANGED key must match 2-15 uppercase letters (see `PROJECT_KEY_PATTERN`):
    // a project created before the rule keeps its legacy key and stays editable. A request that
    // sends no slug never touches the key, its claim or the clash checks.
    if (slug !== undefined) {
      if (slug !== existingProject.slug && !PROJECT_KEY_PATTERN.test(slug)) {
        throw new HTTPException(400, { message: PROJECT_KEY_MESSAGE });
      }

      // #23's mandatory Opus security review of PR #261, finding F1: answer a slug collision
      // before attempting the write where we can, so the common case is a clean 409 rather
      // than a caught driver error. Mirrors `update-workspace.ts`'s own pre-check exactly.
      // The catch below still covers the race between this read and the update.
      const [clash] = await tx
        .select({ id: projectTable.id })
        .from(projectTable)
        .where(and(eq(projectTable.slug, slug), ne(projectTable.id, id)))
        .limit(1);
      if (clash) {
        throw new ProjectSlugTakenError(slug);
      }

      // D1: the new slug can be free among LIVE projects (so the check above passes) while
      // still PERMANENTLY claimed by some other project -- including one that once held this
      // exact slug and renamed away, or whose workspace was hard-deleted. A claim already
      // held by THIS SAME project (i.e. renaming back to a slug it once claimed itself) is
      // not a collision -- the claim table's own guarantee is per-slug, not per-holder, and
      // this project is already its holder of record.
      const [existingClaim] = await tx
        .select({ projectId: projectSlugClaimTable.projectId })
        .from(projectSlugClaimTable)
        .where(eq(projectSlugClaimTable.slug, slug))
        .limit(1);
      if (existingClaim && existingClaim.projectId !== id) {
        throw new ProjectSlugTakenError(slug);
      }
    }

    try {
      const [updatedProject] = await tx
        .update(projectTable)
        .set({
          ...(name !== undefined ? { name } : {}),
          ...(icon !== undefined ? { icon } : {}),
          ...(slug !== undefined ? { slug } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(configuration.kind !== undefined
            ? { kind: configuration.kind }
            : {}),
          ...(configuration.supportLevel !== undefined
            ? { supportLevel: configuration.supportLevel }
            : {}),
          ...(configuration.serviceCalendarId !== undefined
            ? { serviceCalendarId: configuration.serviceCalendarId }
            : {}),
          ...(configuration.serviceCalendarMode !== undefined
            ? { serviceCalendarMode: configuration.serviceCalendarMode }
            : {}),
          ...(configuration.serviceCalendarMode !== undefined
            ? {
                projectSettingsVersion: sql`${projectTable.projectSettingsVersion} + 1`,
              }
            : {}),
          ...(configuration.defaultCommentVisibility !== undefined
            ? {
                defaultCommentVisibility:
                  configuration.defaultCommentVisibility,
              }
            : {}),
          ...(configuration.managerId !== undefined
            ? { managerId: configuration.managerId }
            : {}),
          ...(configuration.startDate !== undefined
            ? { startDate: configuration.startDate }
            : {}),
          ...(configuration.endDate !== undefined
            ? { endDate: configuration.endDate }
            : {}),
          ...(configuration.defaultAssigneeId !== undefined
            ? { defaultAssigneeId: configuration.defaultAssigneeId }
            : {}),
        })
        .where(eq(projectTable.id, id))
        .returning();

      // Claim the new slug PERMANENTLY, same transaction as the rename. Deliberately NOT
      // conditioned on `existingClaim` being absent -- it may already be held by THIS
      // project when renaming back to its own old slug. A concurrent transaction can also
      // claim this slug after the pre-check, then rename/delete its live project before
      // this UPDATE runs. `project_slug_unique` allows this transaction to take the now-free
      // live slug, while the permanent claim remains with the other project. Treat a
      // conflicting insert as success only when the stored claim still belongs to this
      // project; otherwise abort the whole rename with the same 409 as the pre-check.
      //
      // The OLD slug is deliberately left claimed -- see `projectSlugClaimTable`'s
      // schema.ts comment: a claim, once made, is never released, by design.
      if (updatedProject && slug !== undefined) {
        const [claimed] = await tx
          .insert(projectSlugClaimTable)
          .values({ slug, projectId: id })
          .onConflictDoNothing({ target: projectSlugClaimTable.slug })
          .returning({ projectId: projectSlugClaimTable.projectId });

        if (!claimed) {
          const [claimAfterConflict] = await tx
            .select({ projectId: projectSlugClaimTable.projectId })
            .from(projectSlugClaimTable)
            .where(eq(projectSlugClaimTable.slug, slug))
            .limit(1);

          if (claimAfterConflict?.projectId !== id) {
            throw new ProjectSlugTakenError(slug);
          }
        }
      }

      const changedFields = updatedProject
        ? changedProjectGeneralFields(existingProject, updatedProject)
        : [];
      const auditFailed =
        updatedProject && changedFields.length
          ? await appendAuditSavepoint(tx, {
              ...actor,
              workspaceId,
              projectId: id,
              organisationId: existingProject.organisationId,
              action: "project.general_settings_updated",
              entityType: "project",
              entityId: id,
              after: { changedFields },
            })
          : false;
      const receipt = { projectId: id, changedFields };
      if (
        updatedProject?.organisationId &&
        !updatedProject.archivedAt &&
        !updatedProject.deletedAt
      )
        await ensureGeneralRequestTypes(tx);
      await completeIdempotentWrite(tx, attempt, receipt);
      return {
        updatedProject,
        receipt,
        auditFailed,
        replayStored: attempt?.completedInTransaction,
      };
    } catch (error) {
      // Exact constraint name, not a substring match on `"slug"` (issue #269): the
      // rename above can only raise `project`'s own `project_slug_unique` --
      // `project_slug_claim`'s insert just above is `onConflictDoNothing`, so its
      // PRIMARY KEY (`project_slug_claim_pkey`) never surfaces as an unhandled
      // unique_violation here the way it can in `create-project.ts`.
      if (
        slug !== undefined &&
        isUniqueViolation(error, "project_slug_unique")
      ) {
        throw new ProjectSlugTakenError(slug);
      }
      throw error;
    }
  }
  const result = await retryDatabaseDeadlock(() =>
    db.transaction((tx) => write(tx, reservation && { ...reservation })),
  );
  if (reservation && result.replayStored)
    reservation.completedInTransaction = true;
  if (result.auditFailed)
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  return result;
}

export default async function updateProject(...args: ProjectEditArguments) {
  return (await writeProject(args)).updatedProject;
}

export async function updateProjectFields(
  id: string,
  workspaceId: string,
  { changes, expected }: ProjectFieldEdit,
  actor: ProjectEditArguments[7],
  reservation?: IdempotentWriteReservation,
) {
  const { name, icon, slug, description, ...settings } = changes;
  return (
    await writeProject(
      [id, name, icon, slug, description, workspaceId, settings, actor],
      expected,
      reservation,
    )
  ).receipt;
}
