import { createId } from "@paralleldrive/cuid2";
import { eq } from "drizzle-orm";
import db from "../../database";
import type { Executor } from "../../database/executor";
import { executorOrDefault } from "../../database/executor";
import { instanceBrandingLogoTable, personTable } from "../../database/schema";

const SINGLETON_KEY = "singleton";

export async function findPersonIdByUserId(
  userId: string,
  executor?: Executor,
) {
  const [person] = await executorOrDefault(executor)
    .select({ id: personTable.id })
    .from(personTable)
    .where(eq(personTable.userId, userId))
    .limit(1);
  return person?.id ?? null;
}

export async function findCurrentInstanceBrandingLogoId(executor?: Executor) {
  const [row] = await executorOrDefault(executor)
    .select({ id: instanceBrandingLogoTable.id })
    .from(instanceBrandingLogoTable)
    .where(eq(instanceBrandingLogoTable.singletonKey, SINGLETON_KEY))
    .limit(1);
  return row?.id ?? null;
}

export async function findInstanceBrandingLogoById(
  id: string,
  executor?: Executor,
) {
  const [row] = await executorOrDefault(executor)
    .select({
      id: instanceBrandingLogoTable.id,
      mimeType: instanceBrandingLogoTable.mimeType,
      size: instanceBrandingLogoTable.size,
      data: instanceBrandingLogoTable.data,
      updatedAt: instanceBrandingLogoTable.updatedAt,
    })
    .from(instanceBrandingLogoTable)
    .where(eq(instanceBrandingLogoTable.id, id))
    .limit(1);
  return row ?? null;
}

export async function upsertInstanceBrandingLogo(
  values: {
    mimeType: string;
    size: number;
    data: Buffer;
    updatedBy: string | null;
  },
  executor?: Executor,
) {
  const target = executor ?? db;
  const [saved] = await target
    .insert(instanceBrandingLogoTable)
    .values({
      singletonKey: SINGLETON_KEY,
      mimeType: values.mimeType,
      size: values.size,
      data: values.data,
      updatedBy: values.updatedBy,
    })
    .onConflictDoUpdate({
      target: instanceBrandingLogoTable.singletonKey,
      set: {
        id: createId(),
        mimeType: values.mimeType,
        size: values.size,
        data: values.data,
        updatedBy: values.updatedBy,
        updatedAt: new Date(),
      },
    })
    .returning({
      id: instanceBrandingLogoTable.id,
      size: instanceBrandingLogoTable.size,
      mimeType: instanceBrandingLogoTable.mimeType,
    });
  return saved ?? null;
}

export async function deleteInstanceBrandingLogo(executor?: Executor) {
  const deleted = await executorOrDefault(executor)
    .delete(instanceBrandingLogoTable)
    .where(eq(instanceBrandingLogoTable.singletonKey, SINGLETON_KEY))
    .returning({ id: instanceBrandingLogoTable.id });
  return deleted.length > 0;
}

export function buildBrandingLogoUrl(id: string | null) {
  return id ? `/api/public/branding/logo/${id}` : null;
}
