import { isIanaTimeZone } from "@taskdesk/domain";
import { z } from "../../openapi";

/**
 * The `instance_setting` columns God Mode → General and Storage edit that the data model names.
 * Fields the contract describes only in prose (instance name, support email, terms and privacy
 * URLs, health thresholds) have no named column and are not part of this DTO.
 */
const extension = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]{1,16}$/u, "invalid_extension");

export const settingsFields = {
  approvalDefaultExpiryDays: z.number().int().min(1).max(90),
  clarificationWindowDays: z.number().int().min(1).max(365),
  reopenWindowDays: z.number().int().min(1).max(365),
  notificationRetentionDays: z.number().int().min(1).max(3650),
  cspMode: z.enum(["report_only", "enforce"]),
  invitationLifetimeHours: z.number().int().min(1).max(720),
  customerInvitationCreateWindowMinutes: z.number().int().min(1).max(1440),
  customerInvitationPerInviterLimit: z.number().int().min(1).max(10_000),
  customerInvitationPerOrganisationLimit: z.number().int().min(1).max(10_000),
  customerInvitationResendCooldownSeconds: z.number().int().min(1).max(86_400),
  anonymousRateLimitWindowMs: z.number().int().min(60_000).max(86_400_000),
  anonymousRateLimitMax: z.number().int().min(1).max(10_000),
  mcpWriteCeilingPerMinute: z.number().int().min(1).max(100),
  apiKeyBurstThreshold: z.number().int().min(1).max(100_000),
  portalSubmissionDailyCap: z.number().int().min(1).max(1000),
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine(isIanaTimeZone, "unknown_timezone"),
  workspaceManagersMayCreateOrganisations: z.boolean(),
  workspaceOrganisationCap: z.number().int().min(1).max(1000),
  attachmentMaxBytes: z.number().int().min(1024).max(2_147_483_647),
  attachmentMaxPerItem: z.number().int().min(1).max(10_000),
  attachmentAllowedExtensions: z
    .array(extension)
    .min(1)
    .max(200)
    .transform((values) => [...new Set(values)]),
};

export const patchSettingsBody = z
  .object({
    /** The `updatedAt` the caller last read; a different stored value answers 409. */
    expectedUpdatedAt: z.string().datetime(),
    changes: z
      .object(settingsFields)
      .partial()
      .strict()
      .refine((value) => Object.keys(value).length > 0, "no_changes"),
  })
  .strict();

export const settingsResponseSchema = z.object({
  hasWorkspaces: z.boolean(),
  updatedAt: z.string().datetime(),
  settings: z.object({
    approvalDefaultExpiryDays: z.number().int(),
    clarificationWindowDays: z.number().int(),
    reopenWindowDays: z.number().int(),
    notificationRetentionDays: z.number().int(),
    cspMode: z.enum(["report_only", "enforce"]),
    invitationLifetimeHours: z.number().int(),
    customerInvitationCreateWindowMinutes: z.number().int(),
    customerInvitationPerInviterLimit: z.number().int(),
    customerInvitationPerOrganisationLimit: z.number().int(),
    customerInvitationResendCooldownSeconds: z.number().int(),
    anonymousRateLimitWindowMs: z.number().int(),
    anonymousRateLimitMax: z.number().int(),
    mcpWriteCeilingPerMinute: z.number().int(),
    apiKeyBurstThreshold: z.number().int(),
    portalSubmissionDailyCap: z.number().int(),
    timezone: z.string(),
    workspaceManagersMayCreateOrganisations: z.boolean(),
    workspaceOrganisationCap: z.number().int(),
    attachmentMaxBytes: z.number().int(),
    attachmentMaxPerItem: z.number().int(),
    attachmentAllowedExtensions: z.array(z.string()),
  }),
});

export type SettingsChanges = z.infer<typeof patchSettingsBody>["changes"];
export type SettingsResponse = z.infer<typeof settingsResponseSchema>;
