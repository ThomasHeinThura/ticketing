import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  parseReplayBody,
  parseReplayReceipt,
  replayResultUnavailable,
  revalidateIdempotent200,
  sameJson,
  utf8StoredForm,
  utf8StoredJsonForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { getDashboard, listWidgets } from "./dashboard.repository";
import { holds, identityOf } from "./http";
import { createDashboardBody, updateDashboardBody } from "./schema";

const replayWidgetSchema = z.strictObject({
  id: z.string(),
  reportKey: z.string().nullable(),
  savedViewId: z.string().nullable(),
  chartType: z.enum(["bar", "line", "table", "number"]),
  filters: z.record(z.string(), z.unknown()),
  x: z.number().int(),
  y: z.number().int(),
  w: z.number().int(),
  h: z.number().int(),
});
export const replayedDashboardSchema = z.strictObject({
  id: z.string(),
  workspaceId: z.string(),
  ownerId: z.string().nullable(),
  name: z.string(),
  scope: z.enum(["personal", "workspace"]),
  isDefault: z.boolean(),
  version: z.number().int(),
  canEdit: z.boolean(),
  widgetCount: z.number().int(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
  widgets: z.array(replayWidgetSchema),
});
export type ReplayedDashboard = z.infer<typeof replayedDashboardSchema>;
type DashboardInputWidget = {
  id?: string | undefined;
  reportKey?: string | null | undefined;
  savedViewId?: string | null | undefined;
  chartType: "bar" | "line" | "table" | "number";
  filters: Record<string, unknown>;
  x: number;
  y: number;
  w: number;
  h: number;
};

export function unavailableDashboardReplay(): never {
  replayResultUnavailable("dashboard_replay_result_unavailable");
}

function receipt(value: unknown): ReplayedDashboard {
  return parseReplayReceipt(
    replayedDashboardSchema,
    value,
    unavailableDashboardReplay,
  );
}

function widgetContent(widget: DashboardInputWidget) {
  return {
    reportKey: widget.reportKey ?? null,
    savedViewId: widget.savedViewId ?? null,
    chartType: widget.chartType,
    filters: utf8StoredJsonForm(widget.filters),
    x: widget.x,
    y: widget.y,
    w: widget.w,
    h: widget.h,
  };
}

function receiptWidgetContent(widget: ReplayedDashboard["widgets"][number]) {
  return {
    reportKey: widget.reportKey,
    savedViewId: widget.savedViewId,
    chartType: widget.chartType,
    filters: widget.filters,
    x: widget.x,
    y: widget.y,
    w: widget.w,
    h: widget.h,
  };
}

function byPosition(
  left: { x: number; y: number; w: number; h: number },
  right: { x: number; y: number; w: number; h: number },
) {
  return (
    left.y - right.y || left.x - right.x || left.w - right.w || left.h - right.h
  );
}

export function dashboardWidgetsMatch(
  input: readonly DashboardInputWidget[],
  body: readonly ReplayedDashboard["widgets"][number][],
): boolean {
  if (input.length !== body.length) return false;
  const expected = input.map(widgetContent).sort(byPosition);
  const actual = body.map(receiptWidgetContent).sort(byPosition);
  if (!sameJson(expected, actual)) return false;
  for (const widget of input) {
    if (!widget.id) continue;
    const actualWidget = body.find((entry) => entry.id === widget.id);
    if (
      actualWidget &&
      !sameJson(widgetContent(widget), receiptWidgetContent(actualWidget))
    )
      return false;
  }
  return true;
}

export function createdDashboardReceiptMatches(
  input: z.infer<typeof createDashboardBody>,
  body: ReplayedDashboard,
  personId: string,
): boolean {
  return (
    body.workspaceId === input.workspaceId &&
    body.name === utf8StoredForm(input.name) &&
    body.scope === input.scope &&
    body.ownerId === (input.scope === "personal" ? personId : null) &&
    body.version === 1 &&
    body.isDefault ===
      (input.scope === "workspace" && input.isDefault === true) &&
    dashboardWidgetsMatch(input.widgets ?? [], body.widgets)
  );
}

export function updatedDashboardReceiptMatches(
  input: z.infer<typeof updateDashboardBody>,
  body: ReplayedDashboard,
  id: string,
): boolean {
  if (body.id !== id || body.version !== input.version + 1) return false;
  if (input.name !== undefined && body.name !== utf8StoredForm(input.name))
    return false;
  if (
    input.isDefault !== undefined &&
    body.scope === "workspace" &&
    body.isDefault !== input.isDefault
  )
    return false;
  if (
    input.widgets !== undefined &&
    !dashboardWidgetsMatch(input.widgets, body.widgets)
  )
    return false;
  return true;
}

async function requireLiveDashboardMatch(
  c: Context,
  body: ReplayedDashboard,
  row: NonNullable<Awaited<ReturnType<typeof getDashboard>>>,
  personId: string,
  canManage: boolean,
) {
  const { detail } = await import("./index");
  const live = await detail(c, row, personId, canManage);
  if (!sameJson(live, body)) unavailableDashboardReplay();
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createDashboardBody,
    unavailableDashboardReplay,
  );
  const body = receipt(value);
  const identity = await identityOf(c);
  const canManage = await holds(c, "workspace:manage_settings");
  if (input.scope === "workspace" && !canManage)
    throw new HTTPException(403, { message: "Insufficient permissions" });
  const widgets = input.widgets ?? [];
  const { checkWidgets, visibleWidgets } = await import("./index");
  await checkWidgets(widgets, identity.personId, c.get("userId") as string);
  if (
    (await visibleWidgets(c, input.workspaceId, identity.personId, widgets))
      .length !== widgets.length
  )
    throw new HTTPException(404, { message: "Widget not found" });
  if (!createdDashboardReceiptMatches(input, body, identity.personId))
    unavailableDashboardReplay();
  const row = await getDashboard(input.workspaceId, identity.personId, body.id);
  if (!row) throw new HTTPException(404, { message: "Dashboard not found" });
  await requireLiveDashboardMatch(c, body, row, identity.personId, canManage);
}

async function validateUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateDashboardBody,
    unavailableDashboardReplay,
  );
  const body = receipt(value);
  const identity = await identityOf(c);
  const workspaceId = c.get("workspaceId") as string;
  const id = c.req.param("id") ?? "";
  const row = await getDashboard(workspaceId, identity.personId, id);
  if (!row) throw new HTTPException(404, { message: "Dashboard not found" });
  const canManage = await holds(c, "workspace:manage_settings");
  const allowed =
    row.scope === "workspace" ? canManage : row.ownerId === identity.personId;
  if (!allowed)
    throw new HTTPException(403, { message: "Insufficient permissions" });
  const { checkWidgets, visibleWidgets } = await import("./index");
  const currentWidgets = await listWidgets(id);
  if (
    (await visibleWidgets(c, workspaceId, identity.personId, currentWidgets))
      .length !== currentWidgets.length
  )
    throw new HTTPException(404, { message: "Dashboard not found" });
  if (input.widgets) {
    await checkWidgets(
      input.widgets,
      identity.personId,
      c.get("userId") as string,
    );
    if (
      (await visibleWidgets(c, workspaceId, identity.personId, input.widgets))
        .length !== input.widgets.length
    )
      throw new HTTPException(404, { message: "Widget not found" });
  }
  if (
    body.workspaceId !== workspaceId ||
    !updatedDashboardReceiptMatches(input, body, id)
  )
    unavailableDashboardReplay();
  await requireLiveDashboardMatch(c, body, row, identity.personId, canManage);
}

export const revalidateCreateDashboardReplay = revalidateIdempotent200(
  unavailableDashboardReplay,
  validateCreate,
  201,
);
export const revalidateUpdateDashboardReplay = revalidateIdempotent200(
  unavailableDashboardReplay,
  validateUpdate,
);
