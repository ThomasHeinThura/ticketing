import { randomUUID } from "node:crypto";
import db, { schema } from "../../../apps/api/src/database";
import type { Tenant } from "./approval-fixtures";
import { requireRow } from "./fixtures";

export async function createLinkedSubmission(
  tenant: Tenant,
  input: {
    organisationId: string;
    requesterId: string;
    workItemId: string;
    state?: string;
    customerVisibility?: "private" | "organisation";
  },
) {
  const [requestType] = await db
    .insert(schema.requestTypeTable)
    .values({
      workspaceId: tenant.workspaceId,
      key: `portal-rank-${randomUUID()}`,
      name: "Backlog request",
      group: "General",
      workItemTypeId: tenant.type.id,
      formSchema: { fields: [] },
      published: true,
      customerVisible: true,
    })
    .returning();
  if (!requestType) throw new Error("request type missing");
  const [version] = await db
    .insert(schema.requestTypeVersionTable)
    .values({
      workspaceId: tenant.workspaceId,
      requestTypeId: requestType.id,
      number: 1,
      formSchema: { fields: [] },
      workItemTypeId: tenant.type.id,
    })
    .returning();
  if (!version) throw new Error("request type version missing");
  return requireRow(
    await db
      .insert(schema.submissionTable)
      .values({
        organisationId: input.organisationId,
        requesterId: input.requesterId,
        requestTypeId: requestType.id,
        requestTypeVersionId: version.id,
        formData: {},
        state: input.state ?? "accepted",
        submittedAt: new Date(),
        customerVisibility: input.customerVisibility ?? "organisation",
        workItemId: input.workItemId,
      })
      .returning(),
    "linked submission",
  );
}

export async function enableIntake(tenant: Tenant) {
  await db
    .insert(schema.instanceFeatureFlagTable)
    .values({ featureKey: "feature.intake", enabled: true, locked: false })
    .onConflictDoUpdate({
      target: schema.instanceFeatureFlagTable.featureKey,
      set: { enabled: true, locked: false },
    });
  await db
    .insert(schema.workspaceFeatureFlagTable)
    .values({
      workspaceId: tenant.workspaceId,
      featureKey: "feature.intake",
      enabled: true,
    })
    .onConflictDoUpdate({
      target: [
        schema.workspaceFeatureFlagTable.workspaceId,
        schema.workspaceFeatureFlagTable.featureKey,
      ],
      set: { enabled: true },
    });
}
