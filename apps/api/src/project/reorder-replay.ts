import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import type { projectTable } from "../database/schema";
import { z } from "../openapi";
import { type ListReach, listReachOf } from "../utils/reach-filtered-list";
import { listLiveWorkspaceProjectsInOrder } from "./reorder.repository";
import { reorderProjectsBody } from "./schema";

const replayTimestamp = z.string().datetime();

export const replayProjectRow = z.strictObject({
  id: z.string(),
  workspaceId: z.string(),
  slug: z.string(),
  icon: z.string().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  defaultCommentVisibility: z.enum(["public", "internal"]),
  defaultBillable: z.boolean(),
  kind: z.enum(["project", "managed_service"]),
  health: z.enum(["red", "amber", "green"]).nullable(),
  supportLevel: z.enum(["L1", "L2", "L3"]).nullable(),
  serviceCalendarId: z.string().nullable(),
  slaPolicyId: z.string().nullable(),
  slaPolicyMode: z.enum(["inherit", "override"]),
  serviceCalendarMode: z.enum(["inherit", "override"]),
  stateSetMode: z.enum(["inherit", "override"]),
  projectSettingsVersion: z.number().int().positive(),
  parentId: z.string().nullable(),
  ownerTeamId: z.string().nullable(),
  managerId: z.string().nullable(),
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  defaultAssigneeId: z.string().nullable(),
  organisationId: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: replayTimestamp,
  archivedAt: replayTimestamp.nullable(),
  archiveVersion: z.number().int().min(0).max(9007199254740991),
  organisationDeletionOperationId: z.string().nullable(),
  deletedAt: replayTimestamp.nullable(),
  purgeAfter: replayTimestamp.nullable(),
  position: z.number().int(),
  lastTaskNumber: z.number().int(),
  status: z.enum(["planning", "active", "on_hold", "closed"]),
  objective: z.string().nullable(),
  inScope: z.string().nullable(),
  outOfScope: z.string().nullable(),
  successCriteria: z.string().nullable(),
  statusNote: z.string().nullable(),
  statusNoteAt: replayTimestamp.nullable(),
});

export type ProjectReorderReplayRow = z.infer<typeof replayProjectRow>;

type ProjectSelectRow = typeof projectTable.$inferSelect;
type AssertNever<T extends never> = T;
export type ProjectReorderReplayRowKeysMatchSelect = [
  AssertNever<Exclude<keyof ProjectSelectRow, keyof ProjectReorderReplayRow>>,
  AssertNever<Exclude<keyof ProjectReorderReplayRow, keyof ProjectSelectRow>>,
];

type SubmittedProject = Readonly<{ id: string; position: number }>;

const boundedReplayReceipt = z.strictObject({
  __kind: z.literal("project_reorder_replay"),
  workspaceId: z.string(),
  requestedOrder: z.array(z.string()),
});

export type ProjectReorderBoundedReplayReceipt = z.infer<
  typeof boundedReplayReceipt
>;

export function validateProjectReorderBoundedReplayReceipt(
  value: unknown,
  workspaceId: string,
  projects: readonly SubmittedProject[],
): ProjectReorderBoundedReplayReceipt | undefined {
  const parsed = boundedReplayReceipt.safeParse(value);
  if (!parsed.success || parsed.data.workspaceId !== workspaceId)
    return undefined;
  const requestedOrder = [...projects]
    .sort((a, b) => a.position - b.position)
    .map((project) => project.id);
  if (new Set(requestedOrder).size !== requestedOrder.length) return undefined;
  if (
    parsed.data.requestedOrder.length !== requestedOrder.length ||
    parsed.data.requestedOrder.some((id, index) => id !== requestedOrder[index])
  )
    return undefined;
  return parsed.data;
}

function replayRows(
  rows: readonly ProjectSelectRow[],
): ProjectReorderReplayRow[] {
  return JSON.parse(JSON.stringify(rows)) as ProjectReorderReplayRow[];
}

export function validateProjectReorderReplayReceipt(
  value: unknown,
  workspaceId: string,
  projects: readonly SubmittedProject[],
): ProjectReorderReplayRow[] | undefined {
  const parsed = z.array(replayProjectRow).safeParse(value);
  if (!parsed.success) return undefined;

  const requestedOrder = [...projects]
    .sort((a, b) => a.position - b.position)
    .map((project) => project.id);
  const requestedIds = new Set(requestedOrder);
  if (requestedIds.size !== requestedOrder.length) return undefined;

  const rows = parsed.data;
  const seen = new Set<string>();
  let requestedIndex = 0;
  let previousPosition = -1;
  for (const row of rows) {
    if (seen.has(row.id)) return undefined;
    seen.add(row.id);
    if (
      row.workspaceId !== workspaceId ||
      row.position <= previousPosition ||
      row.deletedAt !== null
    )
      return undefined;
    previousPosition = row.position;
    if (!requestedIds.has(row.id)) continue;
    if (row.id !== requestedOrder[requestedIndex]) return undefined;
    requestedIndex += 1;
  }
  return requestedIndex === requestedOrder.length ? rows : undefined;
}

export async function revalidateProjectReorderReplay(
  reach: ListReach,
  workspaceId: string,
  projects: readonly SubmittedProject[],
  stored: unknown,
): Promise<ProjectReorderReplayRow[]> {
  const reachable = new Set(await reach.reachableProjectIds([workspaceId]));
  if (projects.some(({ id }) => !reachable.has(id))) {
    throw new HTTPException(404, { message: "Project not found" });
  }

  if (
    validateProjectReorderBoundedReplayReceipt(stored, workspaceId, projects)
  ) {
    const rows = replayRows(
      await listLiveWorkspaceProjectsInOrder(db, workspaceId, [...reachable]),
    );
    const liveIds = new Set(rows.map((row) => row.id));
    if (projects.some(({ id }) => !liveIds.has(id))) {
      throw new HTTPException(404, { message: "Project not found" });
    }
    return rows;
  }

  const rows = validateProjectReorderReplayReceipt(
    stored,
    workspaceId,
    projects,
  );
  if (!rows) unavailableProjectReorderReplay();
  return rows.filter((row) => reachable.has(row.id));
}

function unavailableProjectReorderReplay(): never {
  throw new HTTPException(409, {
    message: "project_reorder_replay_result_unavailable",
  });
}

export const requireProjectReorderOnReplay: MiddlewareHandler<{
  Variables: { workspaceId: string };
}> = async (c, next) => {
  await next();
  const replay = c.res;
  if (replay.status !== 200 || !replay.headers.has("idempotent-replayed"))
    return;

  try {
    const input = reorderProjectsBody.safeParse(await c.req.json());
    if (!input.success)
      throw new HTTPException(400, { message: "Invalid body" });

    const stored: unknown = await replay
      .clone()
      .json()
      .catch(() => undefined);
    const readable = await revalidateProjectReorderReplay(
      listReachOf(c),
      c.get("workspaceId"),
      input.data.projects,
      stored,
    );
    if (Array.isArray(stored) && readable.length === stored.length) return;

    const headers = new Headers(replay.headers);
    headers.delete("content-length");
    c.header("Content-Length", undefined);
    c.res = new Response(JSON.stringify(readable), { status: 200, headers });
  } catch (error) {
    c.header("idempotent-replayed");
    throw error;
  }
};
