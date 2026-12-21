import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  parseReplayBody,
  parseReplayReceipt,
  replayResultUnavailable,
  replayTimestamp,
  revalidateIdempotent200,
  timestampEqual,
  utf8StoredForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import { resolveCatalogueKey } from "./catalogue-key";
import { listProjectLabels } from "./project-repository";
import { projectCatalogueLabelBody } from "./project-schema";
import { findLabelById, type LabelRow } from "./repository";
import { attachLabelBody, createLabelBody, updateLabelBody } from "./schema";

export const replayedLabelSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  key: z.string().nullable(),
  color: z.string(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
  taskId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  projectId: z.null(),
});
export const replayedProjectLabelSchema = replayedLabelSchema.extend({
  projectId: z.string(),
});
export type ReplayedLabel = z.infer<typeof replayedLabelSchema>;
export type ReplayedProjectLabel = z.infer<typeof replayedProjectLabelSchema>;

export function unavailableLabelReplay(): never {
  replayResultUnavailable("label_replay_result_unavailable");
}

function receipt(value: unknown): ReplayedLabel {
  return parseReplayReceipt(replayedLabelSchema, value, unavailableLabelReplay);
}

function projectReceipt(value: unknown): ReplayedProjectLabel {
  return parseReplayReceipt(
    replayedProjectLabelSchema,
    value,
    unavailableLabelReplay,
  );
}

async function requestIdentity(c: Context) {
  const session = c.get("session") as { impersonatedBy?: string | null } | null;
  const identity = await resolveRequestIdentity({
    userId: c.get("userId"),
    apiKey: c.get("apiKey"),
    impersonatedBy: session?.impersonatedBy,
  });
  if (!identity) throw new HTTPException(403, { message: "Forbidden" });
  return identity;
}

function labelRowMatches(
  row: LabelRow,
  body: ReplayedLabel | ReplayedProjectLabel,
): boolean {
  return (
    row.id === body.id &&
    row.name === body.name &&
    row.key === body.key &&
    row.color === body.color &&
    row.taskId === body.taskId &&
    row.workspaceId === body.workspaceId &&
    row.projectId === body.projectId &&
    timestampEqual(body.createdAt, row.createdAt) &&
    timestampEqual(body.updatedAt, row.updatedAt)
  );
}

async function requireLiveLabel(
  c: Context,
  body: ReplayedLabel,
  identity?: Awaited<ReturnType<typeof requestIdentity>>,
) {
  const live = await findLabelById(
    identity ?? (await requestIdentity(c)),
    body.id,
  );
  if (!live) throw new HTTPException(404, { message: "Label not found" });
  if (!labelRowMatches(live, body)) unavailableLabelReplay();
}

async function requireLiveProjectLabel(
  c: Context,
  body: ReplayedProjectLabel,
  projectId: string,
) {
  const rows = await listProjectLabels(await requestIdentity(c), projectId);
  const live = rows.find((row) => row.id === body.id);
  if (!live) throw new HTTPException(404, { message: "Label not found" });
  if (live.projectId !== body.projectId || !labelRowMatches(live, body))
    unavailableLabelReplay();
}

export function createdLabelReceiptMatches(
  input: z.infer<typeof createLabelBody>,
  body: ReplayedLabel,
): boolean {
  if (body.workspaceId !== input.workspaceId) return false;
  if (body.name !== utf8StoredForm(input.name)) return false;
  if (input.taskId) return body.taskId === input.taskId && body.key === null;
  return (
    body.taskId === null &&
    body.key === resolveCatalogueKey(input.name, input.key)
  );
}

export function updatedLabelReceiptMatches(
  input: z.infer<typeof updateLabelBody>,
  body: ReplayedLabel,
  id: string,
): boolean {
  return (
    body.id === id &&
    body.name === utf8StoredForm(input.name) &&
    body.color === utf8StoredForm(input.color)
  );
}

export function attachedLabelReceiptMatches(
  input: z.infer<typeof attachLabelBody>,
  body: ReplayedLabel,
  id: string,
  source?: {
    id: string;
    name: string;
    color: string;
    taskId: string | null;
    workspaceId: string | null;
    projectId: string | null;
  },
): boolean {
  if (!source || body.taskId !== input.taskId || source.projectId !== null)
    return false;
  if (body.id === id) return source.id === id && source.taskId === input.taskId;
  return (
    source.id === id &&
    source.taskId === null &&
    source.projectId === null &&
    source.name === body.name &&
    source.workspaceId === body.workspaceId &&
    body.key === null &&
    body.projectId === null
  );
}

export function projectLabelReceiptMatches(
  input: z.infer<typeof projectCatalogueLabelBody>,
  body: ReplayedProjectLabel,
  projectId: string,
  id?: string,
): boolean {
  return (
    body.projectId === projectId &&
    body.name === utf8StoredForm(input.name) &&
    (id === undefined || body.color === utf8StoredForm(input.color)) &&
    (id === undefined || body.id === id)
  );
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createLabelBody,
    unavailableLabelReplay,
  );
  const body = receipt(value);
  if (!createdLabelReceiptMatches(input, body)) unavailableLabelReplay();
  await requireLiveLabel(c, body);
}

async function validateUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateLabelBody,
    unavailableLabelReplay,
  );
  const body = receipt(value);
  if (!updatedLabelReceiptMatches(input, body, c.req.param("id") ?? ""))
    unavailableLabelReplay();
  await requireLiveLabel(c, body);
}

// A successful move deletes its task-bound source id, so the registered route's label lookup
// rejects that retry with 404 before this replay validator can run.
async function validateAttach(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    attachLabelBody,
    unavailableLabelReplay,
  );
  const body = receipt(value);
  const identity = await requestIdentity(c);
  const sourceId = c.req.param("id") ?? "";
  const source = await findLabelById(identity, sourceId);
  if (!source) throw new HTTPException(404, { message: "Label not found" });
  if (!attachedLabelReceiptMatches(input, body, sourceId, source))
    unavailableLabelReplay();
  await requireLiveLabel(c, body, identity);
}

async function validateProjectCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    projectCatalogueLabelBody,
    unavailableLabelReplay,
  );
  const body = projectReceipt(value);
  const projectId = c.req.param("projectId") ?? "";
  if (!projectLabelReceiptMatches(input, body, projectId))
    unavailableLabelReplay();
  await requireLiveProjectLabel(c, body, projectId);
}

async function validateProjectUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    projectCatalogueLabelBody,
    unavailableLabelReplay,
  );
  const body = projectReceipt(value);
  const projectId = c.req.param("projectId") ?? "";
  if (
    !projectLabelReceiptMatches(input, body, projectId, c.req.param("id") ?? "")
  )
    unavailableLabelReplay();
  await requireLiveProjectLabel(c, body, projectId);
}

export const revalidateCreateLabelReplay = revalidateIdempotent200(
  unavailableLabelReplay,
  validateCreate,
);
export const revalidateAttachLabelReplay = revalidateIdempotent200(
  unavailableLabelReplay,
  validateAttach,
);
export const revalidateUpdateLabelReplay = revalidateIdempotent200(
  unavailableLabelReplay,
  validateUpdate,
);
export const revalidateCreateProjectLabelReplay = revalidateIdempotent200(
  unavailableLabelReplay,
  validateProjectCreate,
);
export const revalidateUpdateProjectLabelReplay = revalidateIdempotent200(
  unavailableLabelReplay,
  validateProjectUpdate,
);
