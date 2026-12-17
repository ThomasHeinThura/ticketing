import { z } from "../openapi";

export const workspaceIdQuery = z.object({
  workspaceId: z.string(),
  projectId: z
    .string()
    .min(1)
    .refine((value) => !value.includes("\u0000"), "Invalid project ID")
    .optional(),
});
