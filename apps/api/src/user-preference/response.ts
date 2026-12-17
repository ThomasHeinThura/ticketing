import { z } from "../openapi";
import { PROJECT_LIST_PREFERENCE_VALUE_SCHEMA } from "./whitelist";

export const settingsSchema = z
  .object({
    settings: z.record(z.string(), z.unknown()).openapi({
      description:
        "The caller's stored settings keyed by settings key, e.g. `density` and `layout.<projectId>`.",
    }),
  })
  .openapi("MeSettings");

export const workspaceProjectListSettingsSchema = z
  .object({
    value: PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.nullable().openapi({
      description:
        "The caller's projected project-list preference in this workspace. Null means the default custom workspace order, all project kinds and no pins.",
    }),
    revision: z
      .string()
      .length(43)
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .openapi({
        description:
          "Base64url SHA-256 revision of the canonical projected value, including the empty state.",
      }),
  })
  .openapi("WorkspaceProjectListSettings");
