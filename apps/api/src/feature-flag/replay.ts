import type { Context } from "hono";
import { requireCurrentInstanceAdmin } from "../instance/require-instance-admin";
import {
  parseReplayBody,
  replayResultUnavailable,
  revalidateIdempotent200,
  sameJson,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { listInstanceFeatures } from "./repository";
import { patchInstanceFeaturesBody } from "./schema";

const actorSchema = z
  .strictObject({
    id: z.string(),
    name: z.string().nullable(),
  })
  .nullable();

export const replayedInstanceFeatureSchema = z.strictObject({
  key: z.string(),
  enabled: z.boolean(),
  source: z.enum(["project", "workspace", "instance", "default"]),
  locked: z.boolean(),
  defaultEnabled: z.boolean(),
  version: z.number().int().min(0),
  updatedAt: z.string().datetime().nullable(),
  updatedBy: actorSchema,
});
export const replayedInstanceFeaturesSchema = z.strictObject({
  features: z.array(replayedInstanceFeatureSchema),
});
export type ReplayedInstanceFeatures = z.infer<
  typeof replayedInstanceFeaturesSchema
>;

export function unavailableInstanceFeatureReplay(): never {
  replayResultUnavailable("instance_features_replay_result_unavailable");
}

type PatchInput = z.infer<typeof patchInstanceFeaturesBody>;

export function instanceFeatureReceiptMatches(
  input: PatchInput,
  receipt: ReplayedInstanceFeatures,
): boolean {
  const byKey = new Map(
    receipt.features.map((feature) => [feature.key, feature]),
  );
  if (byKey.size !== receipt.features.length) return false;
  const lastChange = new Map<string, PatchInput["changes"][number]>();
  for (const change of input.changes) lastChange.set(change.key, change);
  for (const [key, change] of lastChange) {
    const feature = byKey.get(key);
    if (!feature) return false;
    if (change.enabled !== undefined && feature.enabled !== change.enabled)
      return false;
    if (change.locked !== undefined && feature.locked !== change.locked)
      return false;
  }
  return true;
}

async function validateInstanceFeatures(c: Context, value: unknown) {
  await requireCurrentInstanceAdmin(c, "PATCH", "/api/instance/features");
  const input = await parseReplayBody(
    c,
    patchInstanceFeaturesBody,
    unavailableInstanceFeatureReplay,
  );
  const parsed = replayedInstanceFeaturesSchema.safeParse(value);
  if (!parsed.success) unavailableInstanceFeatureReplay();
  if (!instanceFeatureReceiptMatches(input, parsed.data))
    unavailableInstanceFeatureReplay();
  const live = await listInstanceFeatures();
  if (!sameJson(live, parsed.data.features)) unavailableInstanceFeatureReplay();
}

export const revalidateInstanceFeaturesReplay = revalidateIdempotent200(
  unavailableInstanceFeatureReplay,
  validateInstanceFeatures,
);
