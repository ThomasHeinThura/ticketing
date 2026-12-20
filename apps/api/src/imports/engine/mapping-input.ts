import { z } from "../../openapi";
import { MAPPING_DOMAINS, STATE_GROUPS } from "./adapter";

const opaque = (max: number) => z.string().min(1).max(max);

export const mappingTargetSchema = z.union([
  z.object({ kind: z.literal("target"), id: opaque(128) }).strict(),
  z
    .object({
      kind: z.literal("group"),
      group: z.enum(STATE_GROUPS),
      stateId: opaque(128).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("priority"),
      value: z.enum(["low", "medium", "high", "urgent"]),
    })
    .strict(),
  z.object({ kind: z.literal("placeholder") }).strict(),
  z.object({ kind: z.literal("ignore") }).strict(),
]);

export const mappingBodySchema = z
  .object({
    expectedMappingVersion: z.number().int().min(0).safe(),
    entries: z
      .array(
        z
          .object({
            domain: z.enum(MAPPING_DOMAINS),
            value: opaque(512),
            target: mappingTargetSchema.nullable(),
          })
          .strict(),
      )
      .max(5000),
    confirmProposals: z.boolean().optional(),
  })
  .strict();
