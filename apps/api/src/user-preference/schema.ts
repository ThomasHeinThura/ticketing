import { z } from "../openapi";
import {
  PROJECT_LIST_KIND_OPTIONS,
  PROJECT_LIST_SORT_OPTIONS,
  SAFE_SCOPE_ID_PATTERN,
  WORKSPACE_PROJECT_LIST_MAX_IDS,
} from "./whitelist";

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
const projectListIdOpenApiSchema = {
  type: "string",
  pattern: SAFE_SCOPE_ID_PATTERN.source,
} as const;

const projectListIdsOpenApiSchema = {
  type: "array",
  items: projectListIdOpenApiSchema,
  maxItems: WORKSPACE_PROJECT_LIST_MAX_IDS,
  uniqueItems: true,
} as const;

export const patchWorkspaceProjectListBody = z
  .object({
    value: z.unknown(),
    ifRevision: z.unknown().optional(),
  })
  .passthrough()
  .openapi({
    type: "object",
    properties: {
      value: {
        type: ["object", "null"],
        properties: {
          sort: { type: "string", enum: [...PROJECT_LIST_SORT_OPTIONS] },
          kind: { type: "string", enum: [...PROJECT_LIST_KIND_OPTIONS] },
          pinnedIds: projectListIdsOpenApiSchema,
          order: projectListIdsOpenApiSchema,
        },
        required: ["sort", "kind", "pinnedIds", "order"],
        additionalProperties: false,
        description:
          "The replacement project-list preference, or null to clear. `pinnedIds` and `order` are disjoint and hold at most 512 ids combined.",
      },
      ifRevision: {
        type: "string",
        description:
          "Optional revision the write is based on. A stale supplied revision is a 409; omitting it makes a clear unconditional.",
      },
    },
    required: ["value"],
    additionalProperties: false,
    description:
      "Scoped project-list preference write. Runtime validation keeps malformed JSON/non-object bodies as 400 and semantic preference violations as 422.",
  });
