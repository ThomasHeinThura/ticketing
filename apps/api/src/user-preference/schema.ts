import { z } from "../openapi";

// Semantic validation (key whitelist, per-key value schema) is done in the service and
// answered `422` per settings-hierarchy.md ST-15. The body schema only rejects a body that is
// not a JSON object (`400`).
export const patchSettingsBody = z.record(z.string(), z.unknown()).openapi({
  description:
    "A partial object of whitelisted settings keys (`density`, `layout.<projectId>`, `listGroups.<projectId>`, `columns.<projectId>`, `columnWidths.<projectId>`). A `null` value clears that key.",
});

/** Path validation is deliberately syntactic only in the service, where violations answer `422`. */
export const workspaceProjectListParams = z.object({
  workspaceId: z.string(),
});

/**
 * Wire envelope for the scoped project-list preference. `value` is unknown here because its
 * semantic validation is part of the preference contract and must answer `422`, while malformed
 * JSON and non-object bodies stay `400` in the router.
 */
export const patchWorkspaceProjectListBody = z
  .object({
    value: z.unknown(),
    ifRevision: z.unknown().optional(),
  })
  .passthrough()
  .openapi({
    description:
      "Scoped project-list preference write. `value` is either null (clear) or an object with `sort`, `kind`, `pinnedIds` and `order`; `ifRevision` optionally names the revision the write is based on.",
  });
