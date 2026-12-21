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
import { getProjectWorkspaceId } from "../utils/assert-assignable-user";
import { resolveCallerIdentity } from "../utils/has-project-reach";
import { toSlug } from "./controllers/create-column";
import { findColumnById, listProjectColumnsOrdered } from "./repository";
import { columnSchema } from "./response";
import {
  createColumnBody,
  reorderColumnsBody,
  updateColumnBody,
} from "./schema";

export const replayedColumnSchema = z.strictObject({
  ...columnSchema.shape,
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export const replayedColumnListSchema = z.array(replayedColumnSchema);
export type ReplayedColumn = z.infer<typeof replayedColumnSchema>;

export function unavailableColumnReplay(): never {
  replayResultUnavailable("column_replay_result_unavailable");
}

function receipt(value: unknown): ReplayedColumn {
  return parseReplayReceipt(
    replayedColumnSchema,
    value,
    unavailableColumnReplay,
  );
}

function listReceipt(value: unknown): ReplayedColumn[] {
  return parseReplayReceipt(
    replayedColumnListSchema,
    value,
    unavailableColumnReplay,
  );
}

function columnRowMatches(
  row: NonNullable<Awaited<ReturnType<typeof findColumnById>>>,
  body: ReplayedColumn,
): boolean {
  return (
    row.id === body.id &&
    row.projectId === body.projectId &&
    row.name === body.name &&
    row.slug === body.slug &&
    row.position === body.position &&
    row.icon === body.icon &&
    row.color === body.color &&
    row.isFinal === body.isFinal &&
    timestampEqual(body.createdAt, row.createdAt) &&
    timestampEqual(body.updatedAt, row.updatedAt)
  );
}

async function requireIdentity(c: Context, failureMessage: string) {
  const identity = await resolveCallerIdentity(c, c.get("userId"));
  if (!identity) throw new HTTPException(404, { message: failureMessage });
  return identity;
}

async function requireLiveColumn(
  c: Context,
  body: ReplayedColumn,
): Promise<void> {
  const identity = await requireIdentity(c, "Column not found");
  const live = await findColumnById(identity, body.id);
  if (!live) throw new HTTPException(404, { message: "Column not found" });
  if (!columnRowMatches(live, body)) unavailableColumnReplay();
}

export function createdColumnReceiptMatches(
  input: z.infer<typeof createColumnBody>,
  body: ReplayedColumn,
  projectId: string,
): boolean {
  return (
    body.projectId === projectId &&
    body.name === utf8StoredForm(input.name) &&
    body.slug === toSlug(input.name) &&
    body.icon === (input.icon || null) &&
    body.color === (input.color || null) &&
    body.isFinal === (input.isFinal ?? false)
  );
}

export function updatedColumnReceiptMatches(
  input: z.infer<typeof updateColumnBody>,
  body: ReplayedColumn,
  id: string,
): boolean {
  if (body.id !== id) return false;
  if (input.name !== undefined && body.name !== utf8StoredForm(input.name))
    return false;
  if (input.icon !== undefined && body.icon !== input.icon) return false;
  if (input.color !== undefined && body.color !== input.color) return false;
  if (input.isFinal !== undefined && body.isFinal !== input.isFinal)
    return false;
  return true;
}

export function reorderedColumnsReceiptMatches(
  input: z.infer<typeof reorderColumnsBody>,
  body: ReplayedColumn[],
  projectId: string,
): boolean {
  if (
    body.some(
      (row, index) =>
        index > 0 &&
        row.position < (body[index - 1]?.position ?? Number.MIN_SAFE_INTEGER),
    )
  )
    return false;
  const positions = new Map(input.columns.map((row) => [row.id, row.position]));
  return input.columns.every((column) => {
    const receiptRow = body.find((row) => row.id === column.id);
    return (
      receiptRow !== undefined &&
      receiptRow.projectId === projectId &&
      receiptRow.position === positions.get(column.id)
    );
  });
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createColumnBody,
    unavailableColumnReplay,
  );
  const body = receipt(value);
  if (!createdColumnReceiptMatches(input, body, c.req.param("projectId") ?? ""))
    unavailableColumnReplay();
  await requireLiveColumn(c, body);
}

async function validateUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateColumnBody,
    unavailableColumnReplay,
  );
  const body = receipt(value);
  if (!updatedColumnReceiptMatches(input, body, c.req.param("id") ?? ""))
    unavailableColumnReplay();
  await requireLiveColumn(c, body);
}

async function validateReorder(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    reorderColumnsBody,
    unavailableColumnReplay,
  );
  const projectId = c.req.param("projectId") ?? "";
  const body = listReceipt(value);
  if (!reorderedColumnsReceiptMatches(input, body, projectId))
    unavailableColumnReplay();
  await getProjectWorkspaceId(projectId);
  const identity = await requireIdentity(c, "Project not found");
  const live = await listProjectColumnsOrdered(identity, projectId);
  if (
    live.length !== body.length ||
    !live.every((row) => {
      const receiptRow = body.find((entry) => entry.id === row.id);
      return receiptRow !== undefined && columnRowMatches(row, receiptRow);
    })
  )
    unavailableColumnReplay();
}

export const revalidateCreateColumnReplay = revalidateIdempotent200(
  unavailableColumnReplay,
  validateCreate,
);
export const revalidateUpdateColumnReplay = revalidateIdempotent200(
  unavailableColumnReplay,
  validateUpdate,
);
export const revalidateReorderColumnsReplay = revalidateIdempotent200(
  unavailableColumnReplay,
  validateReorder,
);
