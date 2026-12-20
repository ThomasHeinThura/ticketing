import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  parseReplayBody,
  parseReplayReceipt,
  replayResultUnavailable,
  revalidateIdempotent200,
  sameJson,
  utf8StoredForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import {
  findReplayWorkspaceStateTemplate,
  readReplayWorkspaceProjectSettings,
} from "./project-settings.repository";
import {
  createWorkspaceStateTemplateBodySchema,
  deleteWorkspaceStateTemplateQuerySchema,
  updateWorkspaceProjectSettingsBodySchema,
  updateWorkspaceStateTemplateBodySchema,
} from "./project-settings-schema";

export const replayedWorkspaceProjectSettingsSchema = z.strictObject({
  workspaceId: z.string(),
  defaultSlaPolicyId: z.string().nullable(),
  defaultServiceCalendarId: z.string().nullable(),
  enabledStateTemplateIds: z.array(z.string()),
  version: z.number().int(),
});
export type ReplayedWorkspaceProjectSettings = z.infer<
  typeof replayedWorkspaceProjectSettingsSchema
>;

export const replayedWorkspaceStateTemplateSchema = z.strictObject({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  group: z.enum(["backlog", "unstarted", "started", "completed", "cancelled"]),
  enabled: z.boolean(),
});
export type ReplayedWorkspaceStateTemplate = z.infer<
  typeof replayedWorkspaceStateTemplateSchema
>;

export const replayedDeleteWorkspaceStateTemplateSchema = z.strictObject({
  deleted: z.literal(true),
  id: z.string(),
  version: z.number().int(),
});

export function unavailableProjectSettingsReplay(): never {
  replayResultUnavailable(
    "workspace_project_settings_replay_result_unavailable",
  );
}

function settingsReceipt(value: unknown): ReplayedWorkspaceProjectSettings {
  return parseReplayReceipt(
    replayedWorkspaceProjectSettingsSchema,
    value,
    unavailableProjectSettingsReplay,
  );
}

function templateReceipt(value: unknown): ReplayedWorkspaceStateTemplate {
  return parseReplayReceipt(
    replayedWorkspaceStateTemplateSchema,
    value,
    unavailableProjectSettingsReplay,
  );
}

async function requireLiveSettings(
  body: ReplayedWorkspaceProjectSettings,
): Promise<void> {
  const live = await readReplayWorkspaceProjectSettings(body.workspaceId);
  if (!live) throw new HTTPException(404, { message: "Workspace not found" });
  if (!sameJson(live, body)) unavailableProjectSettingsReplay();
}

async function requireLiveTemplate(
  workspaceId: string,
  body: ReplayedWorkspaceStateTemplate,
): Promise<void> {
  const live = await findReplayWorkspaceStateTemplate(workspaceId, body.id);
  if (!live || live.deletedAt !== null)
    throw new HTTPException(404, { message: "State template not found" });
  if (
    live.id !== body.id ||
    live.key !== body.key ||
    live.name !== body.name ||
    live.group !== body.group ||
    live.enabled !== body.enabled
  )
    unavailableProjectSettingsReplay();
}

export function updatedWorkspaceProjectSettingsReceiptMatches(
  input: z.infer<typeof updateWorkspaceProjectSettingsBodySchema>,
  body: ReplayedWorkspaceProjectSettings,
  workspaceId: string,
): boolean {
  if (body.workspaceId !== workspaceId) return false;
  if (
    body.version !== input.expectedVersion &&
    body.version !== input.expectedVersion + 1
  )
    return false;
  if (
    input.defaultSlaPolicyId !== undefined &&
    body.defaultSlaPolicyId !== input.defaultSlaPolicyId
  )
    return false;
  if (
    input.defaultServiceCalendarId !== undefined &&
    body.defaultServiceCalendarId !== input.defaultServiceCalendarId
  )
    return false;
  return true;
}

export function createdStateTemplateReceiptMatches(
  input: z.infer<typeof createWorkspaceStateTemplateBodySchema>,
  body: ReplayedWorkspaceStateTemplate,
): boolean {
  return (
    body.key === input.key &&
    body.name === utf8StoredForm(input.name) &&
    body.group === input.group &&
    body.enabled === true
  );
}

export function updatedStateTemplateReceiptMatches(
  input: z.infer<typeof updateWorkspaceStateTemplateBodySchema>,
  body: ReplayedWorkspaceStateTemplate,
  stateTemplateId: string,
): boolean {
  if (body.id !== stateTemplateId) return false;
  if (input.name !== undefined && body.name !== utf8StoredForm(input.name))
    return false;
  if (input.group !== undefined && body.group !== input.group) return false;
  if (input.enabled !== undefined && body.enabled !== input.enabled)
    return false;
  return true;
}

async function validateSettings(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateWorkspaceProjectSettingsBodySchema,
    unavailableProjectSettingsReplay,
  );
  const body = settingsReceipt(value);
  if (
    !updatedWorkspaceProjectSettingsReceiptMatches(
      input,
      body,
      c.req.param("workspaceId") ?? "",
    )
  )
    unavailableProjectSettingsReplay();
  await requireLiveSettings(body);
}

async function validateCreateTemplate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createWorkspaceStateTemplateBodySchema,
    unavailableProjectSettingsReplay,
  );
  const body = templateReceipt(value);
  if (!createdStateTemplateReceiptMatches(input, body))
    unavailableProjectSettingsReplay();
  await requireLiveTemplate(c.req.param("workspaceId") ?? "", body);
}

async function validateUpdateTemplate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateWorkspaceStateTemplateBodySchema,
    unavailableProjectSettingsReplay,
  );
  const body = templateReceipt(value);
  if (
    !updatedStateTemplateReceiptMatches(
      input,
      body,
      c.req.param("stateTemplateId") ?? "",
    )
  )
    unavailableProjectSettingsReplay();
  await requireLiveTemplate(c.req.param("workspaceId") ?? "", body);
}

async function validateDeleteTemplate(c: Context, value: unknown) {
  const query = deleteWorkspaceStateTemplateQuerySchema.safeParse(
    c.req.query(),
  );
  if (!query.success) unavailableProjectSettingsReplay();
  const body = parseReplayReceipt(
    replayedDeleteWorkspaceStateTemplateSchema,
    value,
    unavailableProjectSettingsReplay,
  );
  const workspaceId = c.req.param("workspaceId") ?? "";
  const stateTemplateId = c.req.param("stateTemplateId") ?? "";
  if (
    body.id !== stateTemplateId ||
    body.version !== query.data.expectedVersion + 1
  )
    unavailableProjectSettingsReplay();
  const [settings, template] = await Promise.all([
    readReplayWorkspaceProjectSettings(workspaceId),
    findReplayWorkspaceStateTemplate(workspaceId, stateTemplateId),
  ]);
  if (!settings)
    throw new HTTPException(404, { message: "Workspace not found" });
  if (
    !template ||
    template.deletedAt === null ||
    settings.version !== body.version
  )
    unavailableProjectSettingsReplay();
}

export const revalidateUpdateWorkspaceProjectSettingsReplay =
  revalidateIdempotent200(unavailableProjectSettingsReplay, validateSettings);
export const revalidateCreateWorkspaceStateTemplateReplay =
  revalidateIdempotent200(
    unavailableProjectSettingsReplay,
    validateCreateTemplate,
    201,
  );
export const revalidateUpdateWorkspaceStateTemplateReplay =
  revalidateIdempotent200(
    unavailableProjectSettingsReplay,
    validateUpdateTemplate,
  );
export const revalidateDeleteWorkspaceStateTemplateReplay =
  revalidateIdempotent200(
    unavailableProjectSettingsReplay,
    validateDeleteTemplate,
  );
