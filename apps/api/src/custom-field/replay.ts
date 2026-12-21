import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  parseReplayBody,
  parseReplayReceipt,
  replayResultUnavailable,
  replayTimestamp,
  revalidateIdempotent200,
  sameJson,
  timestampEqual,
  utf8StoredForm,
  utf8StoredJsonForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { parseVisibilityCondition, VISIBILITY_OPS } from "./logic";
import { getField, getSection, listFields, listSections } from "./repository";
import { customFieldSchema, customFieldSectionSchema } from "./response";
import {
  createFieldBody,
  createSectionBody,
  reorderFieldsBody,
  reorderSectionsBody,
  setVisibilityBody,
  updateFieldBody,
  updateSectionBody,
} from "./schema";

const nullableReplayTimestamp = replayTimestamp.nullable();

const replayOptionSchema = z.strictObject({
  key: z.string(),
  label: z.string(),
});
const replayVisibilityRowSchema = z.strictObject({
  workItemTypeId: z.string(),
  visible: z.boolean(),
  required: z.boolean(),
});
const replayVisibilityConditionSchema = z.strictObject({
  field_key: z.string(),
  op: z.enum(VISIBILITY_OPS),
  value: z.unknown().optional(),
});

export const replayedCustomFieldSchema = z.strictObject({
  ...customFieldSchema.shape,
  options: z.array(replayOptionSchema),
  visibilityCondition: replayVisibilityConditionSchema.nullable(),
  visibility: z.array(replayVisibilityRowSchema),
  deletedAt: nullableReplayTimestamp,
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export const replayedCustomFieldSectionSchema = z.strictObject({
  ...customFieldSectionSchema.shape,
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export const replayedOkSchema = z.strictObject({ ok: z.literal(true) });
export type ReplayedCustomField = z.infer<typeof replayedCustomFieldSchema>;
export type ReplayedCustomFieldSection = z.infer<
  typeof replayedCustomFieldSectionSchema
>;

export function unavailableCustomFieldReplay(): never {
  replayResultUnavailable("custom_field_replay_result_unavailable");
}

function fieldReceipt(value: unknown): ReplayedCustomField {
  return parseReplayReceipt(
    replayedCustomFieldSchema,
    value,
    unavailableCustomFieldReplay,
  );
}

function sectionReceipt(value: unknown): ReplayedCustomFieldSection {
  return parseReplayReceipt(
    replayedCustomFieldSectionSchema,
    value,
    unavailableCustomFieldReplay,
  );
}

function okReceipt(value: unknown) {
  parseReplayReceipt(replayedOkSchema, value, unavailableCustomFieldReplay);
}

function storedJson(value: unknown): unknown {
  return utf8StoredJsonForm(value);
}

function storedCondition(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  const parsed = parseVisibilityCondition(value);
  if (parsed === "invalid") return Symbol("invalid");
  return storedJson(parsed);
}

function sameVisibility(
  left: readonly {
    workItemTypeId: string;
    visible: boolean;
    required: boolean;
  }[],
  right: readonly {
    workItemTypeId: string;
    visible: boolean;
    required: boolean;
  }[],
): boolean {
  if (left.length !== right.length) return false;
  const byType = new Map(right.map((row) => [row.workItemTypeId, row]));
  return left.every((row) => {
    const other = byType.get(row.workItemTypeId);
    return (
      other !== undefined &&
      other.visible === row.visible &&
      other.required === row.required
    );
  });
}

function fieldRowMatches(
  row: NonNullable<Awaited<ReturnType<typeof getField>>>,
  body: ReplayedCustomField,
): boolean {
  return (
    row.id === body.id &&
    row.workspaceId === body.workspaceId &&
    row.sectionId === body.sectionId &&
    row.entityType === body.entityType &&
    row.key === body.key &&
    row.name === body.name &&
    row.format === body.format &&
    sameJson(row.options, body.options) &&
    sameJson(row.defaultValue, body.defaultValue) &&
    row.helpText === body.helpText &&
    row.customerVisible === body.customerVisible &&
    sameJson(row.visibilityCondition, body.visibilityCondition) &&
    row.position === body.position &&
    (row.deletedAt === null) === (body.deletedAt === null) &&
    (row.deletedAt === null ||
      body.deletedAt === null ||
      timestampEqual(body.deletedAt, row.deletedAt)) &&
    timestampEqual(body.createdAt, row.createdAt) &&
    timestampEqual(body.updatedAt, row.updatedAt) &&
    sameVisibility(row.visibility, body.visibility)
  );
}

async function requireLiveField(
  body: ReplayedCustomField,
  workspaceId: string,
) {
  const live = await getField(body.id, workspaceId);
  if (!live || live.deletedAt !== null)
    throw new HTTPException(404, { message: "Custom field not found" });
  if (!fieldRowMatches(live, body)) unavailableCustomFieldReplay();
}

export function createdFieldReceiptMatches(
  input: z.infer<typeof createFieldBody>,
  body: ReplayedCustomField,
): boolean {
  return (
    body.workspaceId === input.workspaceId &&
    body.sectionId === input.sectionId &&
    body.entityType === "work_item" &&
    body.key === input.key &&
    body.name === utf8StoredForm(input.name) &&
    body.format === input.format &&
    sameJson(body.options, storedJson(input.options)) &&
    sameJson(body.defaultValue, storedJson(input.defaultValue ?? null)) &&
    body.helpText ===
      (input.helpText === undefined || input.helpText === null
        ? null
        : utf8StoredForm(input.helpText)) &&
    body.customerVisible === (input.customerVisible ?? false) &&
    sameJson(
      body.visibilityCondition,
      storedCondition(input.visibilityCondition),
    ) &&
    body.deletedAt === null &&
    sameVisibility(body.visibility, input.visibility ?? [])
  );
}

export function updatedFieldReceiptMatches(
  input: z.infer<typeof updateFieldBody>,
  body: ReplayedCustomField,
  id: string,
  workspaceId: string,
): boolean {
  if (body.id !== id || body.workspaceId !== workspaceId) return false;
  if (input.name !== undefined && body.name !== utf8StoredForm(input.name))
    return false;
  if (input.format !== undefined && body.format !== input.format) return false;
  if (input.sectionId !== undefined && body.sectionId !== input.sectionId)
    return false;
  if (
    input.options !== undefined &&
    !sameJson(body.options, storedJson(input.options))
  )
    return false;
  if (
    input.defaultValue !== undefined &&
    !sameJson(body.defaultValue, storedJson(input.defaultValue))
  )
    return false;
  if (
    input.helpText !== undefined &&
    body.helpText !==
      (input.helpText === null ? null : utf8StoredForm(input.helpText))
  )
    return false;
  if (
    input.customerVisible !== undefined &&
    body.customerVisible !== input.customerVisible
  )
    return false;
  if (
    input.visibilityCondition !== undefined &&
    !sameJson(
      body.visibilityCondition,
      storedCondition(input.visibilityCondition),
    )
  )
    return false;
  return body.deletedAt === null;
}

async function validateCreateField(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createFieldBody,
    unavailableCustomFieldReplay,
  );
  const body = fieldReceipt(value);
  if (!createdFieldReceiptMatches(input, body)) unavailableCustomFieldReplay();
  await requireLiveField(body, input.workspaceId);
}

async function validateUpdateField(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateFieldBody,
    unavailableCustomFieldReplay,
  );
  const body = fieldReceipt(value);
  const workspaceId = c.get("workspaceId") as string;
  if (
    !updatedFieldReceiptMatches(
      input,
      body,
      c.req.param("id") ?? "",
      workspaceId,
    )
  )
    unavailableCustomFieldReplay();
  await requireLiveField(body, workspaceId);
}

async function validateRestoreField(c: Context, value: unknown) {
  const body = fieldReceipt(value);
  const workspaceId = c.get("workspaceId") as string;
  if (
    body.id !== (c.req.param("id") ?? "") ||
    body.workspaceId !== workspaceId ||
    body.deletedAt !== null
  )
    unavailableCustomFieldReplay();
  await requireLiveField(body, workspaceId);
}

async function validateVisibility(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    setVisibilityBody,
    unavailableCustomFieldReplay,
  );
  const body = fieldReceipt(value);
  const workspaceId = c.get("workspaceId") as string;
  if (
    body.id !== (c.req.param("id") ?? "") ||
    body.workspaceId !== workspaceId ||
    body.deletedAt !== null ||
    !sameVisibility(body.visibility, input.visibility)
  )
    unavailableCustomFieldReplay();
  await requireLiveField(body, workspaceId);
}

async function validateReorderFields(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    reorderFieldsBody,
    unavailableCustomFieldReplay,
  );
  okReceipt(value);
  const [fields, sections] = await Promise.all([
    listFields(input.workspaceId),
    listSections(input.workspaceId),
  ]);
  const liveSectionIds = new Set(sections.map((section) => section.id));
  if (input.sections.some((section) => !liveSectionIds.has(section.sectionId)))
    unavailableCustomFieldReplay();
  const flat = input.sections.flatMap((section) => section.fieldIds);
  if (fields.length !== flat.length) unavailableCustomFieldReplay();
  const byId = new Map(fields.map((field) => [field.id, field]));
  let position = 0;
  for (const section of input.sections) {
    for (const fieldId of section.fieldIds) {
      const live = byId.get(fieldId);
      if (
        !live ||
        live.sectionId !== section.sectionId ||
        live.position !== position++
      )
        unavailableCustomFieldReplay();
    }
  }
}

function sectionRowMatches(
  row: NonNullable<Awaited<ReturnType<typeof getSection>>>,
  body: ReplayedCustomFieldSection,
): boolean {
  return (
    row.id === body.id &&
    row.workspaceId === body.workspaceId &&
    row.name === body.name &&
    row.position === body.position &&
    timestampEqual(body.createdAt, row.createdAt) &&
    timestampEqual(body.updatedAt, row.updatedAt)
  );
}

async function requireLiveSection(body: ReplayedCustomFieldSection) {
  const live = await getSection(body.id);
  if (!live || live.workspaceId !== body.workspaceId)
    throw new HTTPException(404, { message: "Section not found" });
  if (!sectionRowMatches(live, body)) unavailableCustomFieldReplay();
}

export function createdSectionReceiptMatches(
  input: z.infer<typeof createSectionBody>,
  body: ReplayedCustomFieldSection,
): boolean {
  return (
    body.workspaceId === input.workspaceId &&
    body.name === utf8StoredForm(input.name)
  );
}

async function validateCreateSection(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createSectionBody,
    unavailableCustomFieldReplay,
  );
  const body = sectionReceipt(value);
  if (!createdSectionReceiptMatches(input, body))
    unavailableCustomFieldReplay();
  await requireLiveSection(body);
}

async function validateUpdateSection(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateSectionBody,
    unavailableCustomFieldReplay,
  );
  const body = sectionReceipt(value);
  if (
    body.id !== (c.req.param("id") ?? "") ||
    body.workspaceId !== (c.get("workspaceId") as string) ||
    body.name !== utf8StoredForm(input.name)
  )
    unavailableCustomFieldReplay();
  await requireLiveSection(body);
}

async function validateReorderSections(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    reorderSectionsBody,
    unavailableCustomFieldReplay,
  );
  okReceipt(value);
  const sections = await listSections(input.workspaceId);
  const byId = new Map(sections.map((section) => [section.id, section]));
  input.sectionIds.forEach((id, position) => {
    const live = byId.get(id);
    if (!live || live.position !== position) unavailableCustomFieldReplay();
  });
  if (sections.length !== input.sectionIds.length)
    unavailableCustomFieldReplay();
}

export const revalidateCreateCustomFieldReplay = revalidateIdempotent200(
  unavailableCustomFieldReplay,
  validateCreateField,
);
export const revalidateUpdateCustomFieldReplay = revalidateIdempotent200(
  unavailableCustomFieldReplay,
  validateUpdateField,
);
export const revalidateRestoreCustomFieldReplay = revalidateIdempotent200(
  unavailableCustomFieldReplay,
  validateRestoreField,
);
export const revalidateCustomFieldVisibilityReplay = revalidateIdempotent200(
  unavailableCustomFieldReplay,
  validateVisibility,
);
export const revalidateReorderCustomFieldsReplay = revalidateIdempotent200(
  unavailableCustomFieldReplay,
  validateReorderFields,
);
export const revalidateCreateCustomFieldSectionReplay = revalidateIdempotent200(
  unavailableCustomFieldReplay,
  validateCreateSection,
);
export const revalidateUpdateCustomFieldSectionReplay = revalidateIdempotent200(
  unavailableCustomFieldReplay,
  validateUpdateSection,
);
export const revalidateReorderCustomFieldSectionsReplay =
  revalidateIdempotent200(
    unavailableCustomFieldReplay,
    validateReorderSections,
  );
