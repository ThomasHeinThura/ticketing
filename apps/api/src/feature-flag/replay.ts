import {
  FEATURE_FLAG_DEFAULTS,
  type FeatureFlag,
  INSTANCE_ONLY_FEATURES,
  LOCKED_FEATURE_DEFAULTS,
  NO_PROJECT_OVERRIDE_FEATURES,
} from "@taskdesk/permissions";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { requireCurrentInstanceAdmin } from "../instance/require-instance-admin";
import {
  parseReplayBody,
  replayResultUnavailable,
  revalidateIdempotent200,
  sameJson,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import { requireActiveProject } from "../project/require-active-project";
import {
  listInstanceFeatures,
  listProjectFeatures,
  listWorkspaceFeatures,
} from "./repository";
import { patchInstanceFeaturesBody, patchLevelFeaturesBody } from "./schema";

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
  const changesByKey = new Map<string, PatchInput["changes"]>();
  for (const change of input.changes) {
    const changes = changesByKey.get(change.key) ?? [];
    changes.push(change);
    changesByKey.set(change.key, changes);
  }
  for (const [key, changes] of changesByKey) {
    const feature = byKey.get(key);
    if (
      !feature ||
      !Object.hasOwn(FEATURE_FLAG_DEFAULTS, key) ||
      feature.source !== "instance"
    )
      return false;
    const expectedVersions = [
      ...new Set(
        changes.flatMap((change) =>
          change.expectedVersion === undefined ? [] : [change.expectedVersion],
        ),
      ),
    ];
    if (expectedVersions.length > 1) return false;
    const expectedVersion = expectedVersions[0];
    const defaultState = {
      exists: false,
      enabled: FEATURE_FLAG_DEFAULTS[key as FeatureFlag],
      locked: LOCKED_FEATURE_DEFAULTS.has(key as FeatureFlag),
    };
    const existingStates = [
      { exists: true, enabled: false, locked: false },
      { exists: true, enabled: false, locked: true },
      { exists: true, enabled: true, locked: false },
      { exists: true, enabled: true, locked: true },
    ];
    const candidates =
      expectedVersion === 0
        ? [defaultState]
        : expectedVersion !== undefined && expectedVersion > 0
          ? existingStates
          : [defaultState, ...existingStates];
    // patchInstanceFeatures reads the pre-batch rows once, so every duplicate entry
    // for a key resolves omitted fields against the same base state, never against
    // the row produced by a preceding duplicate entry.
    const matches = candidates.some((base) => {
      let curEnabled = base.enabled;
      let curLocked = base.locked;
      let writes = 0;
      for (const change of changes) {
        const nextEnabled = change.enabled ?? base.enabled;
        const nextLocked = change.locked ?? base.locked;
        if (
          base.exists &&
          base.enabled === nextEnabled &&
          base.locked === nextLocked
        ) {
          continue;
        }
        curEnabled = nextEnabled;
        curLocked = nextLocked;
        writes += 1;
      }
      if (curEnabled !== feature.enabled || curLocked !== feature.locked) {
        return false;
      }
      if (!base.exists) return feature.version === writes;
      if (expectedVersion !== undefined) {
        return feature.version === expectedVersion + writes;
      }
      return feature.version >= 1 + writes;
    });
    if (!matches) return false;
  }
  return true;
}

async function validateInstanceFeatures(c: Context, value: unknown) {
  // Historical receipts superseded between commit and readback deliberately fail
  // closed with 409 within the 24-hour idempotency key TTL.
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

const inheritedFeatureSchema = z.strictObject({
  enabled: z.boolean(),
  source: z.enum(["workspace", "instance", "default"]),
});

export const replayedLevelFeatureSchema = z.strictObject({
  key: z.string(),
  enabled: z.boolean(),
  source: z.enum(["project", "workspace", "instance", "default"]),
  locked: z.boolean(),
  defaultEnabled: z.boolean(),
  version: z.number().int().min(0),
  updatedAt: z.string().datetime().nullable(),
  updatedBy: actorSchema,
  override: z.boolean().nullable(),
  inherited: inheritedFeatureSchema,
});
export const replayedLevelFeaturesSchema = z.strictObject({
  features: z.array(replayedLevelFeatureSchema),
});
export type ReplayedLevelFeatures = z.infer<typeof replayedLevelFeaturesSchema>;

export function unavailableLevelFeatureReplay(): never {
  replayResultUnavailable("features_replay_result_unavailable");
}

type LevelPatchInput = z.infer<typeof patchLevelFeaturesBody>;

export function levelFeatureReceiptMatches(
  input: LevelPatchInput,
  receipt: ReplayedLevelFeatures,
): boolean {
  const byKey = new Map(
    receipt.features.map((feature) => [feature.key, feature]),
  );
  if (byKey.size !== receipt.features.length) return false;
  const changesByKey = new Map<string, LevelPatchInput["changes"]>();
  for (const change of input.changes) {
    const changes = changesByKey.get(change.key) ?? [];
    changes.push(change);
    changesByKey.set(change.key, changes);
  }
  for (const [key, changes] of changesByKey) {
    const feature = byKey.get(key);
    if (!feature) return false;
    if (changes.length > 1) {
      if (!changes.some((change) => change.enabled === feature.override))
        return false;
    } else if (feature.override !== changes[0]?.enabled) {
      return false;
    }
  }
  return true;
}

async function requireUnimpersonatedFeatureCaller(c: Context) {
  const session = c.get("session") as
    | { impersonatedBy?: string | null }
    | null
    | undefined;
  const identity = await resolveRequestIdentity({
    userId: c.get("userId"),
    apiKey: c.get("apiKey"),
    impersonatedBy: session?.impersonatedBy,
  });
  if (!identity || session?.impersonatedBy)
    throw new HTTPException(403, { message: "impersonation" });
}

async function validateLevelFeatures(
  c: Context,
  value: unknown,
  level: "workspace" | "project",
) {
  await requireUnimpersonatedFeatureCaller(c);
  const input = await parseReplayBody(
    c,
    patchLevelFeaturesBody,
    unavailableLevelFeatureReplay,
  );
  const parsed = replayedLevelFeaturesSchema.safeParse(value);
  if (!parsed.success) unavailableLevelFeatureReplay();
  if (!levelFeatureReceiptMatches(input, parsed.data))
    unavailableLevelFeatureReplay();

  const live =
    level === "workspace"
      ? await listWorkspaceFeatures(c.req.param("workspaceId") ?? "")
      : await listProjectFeatures(
          c.req.param("projectId") ?? "",
          c.get("workspaceId") as string,
        );
  const visible = live.filter(
    (feature) =>
      !INSTANCE_ONLY_FEATURES.has(feature.key) &&
      (level === "workspace" || !NO_PROJECT_OVERRIDE_FEATURES.has(feature.key)),
  );
  if (
    visible.length !== parsed.data.features.length ||
    !sameJson(visible, parsed.data.features)
  )
    unavailableLevelFeatureReplay();
}

async function validateWorkspaceFeatures(c: Context, value: unknown) {
  await validateLevelFeatures(c, value, "workspace");
}

async function validateProjectFeatures(c: Context, value: unknown) {
  const projectId = c.req.param("projectId") ?? "";
  await requireActiveProject(projectId, c.get("workspaceId") as string);
  await validateLevelFeatures(c, value, "project");
}

export const revalidateWorkspaceFeaturesReplay = revalidateIdempotent200(
  unavailableLevelFeatureReplay,
  validateWorkspaceFeatures,
);
export const revalidateProjectFeaturesReplay = revalidateIdempotent200(
  unavailableLevelFeatureReplay,
  validateProjectFeatures,
);
