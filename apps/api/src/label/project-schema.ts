import { z } from "../openapi";

export const projectCatalogueLabelBody = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .refine((value) => !value.includes("\0"), "Invalid label name"),
  color: z
    .string()
    .min(1)
    .refine((value) => !value.includes("\0"), "Invalid label colour"),
});
