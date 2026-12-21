import type { ResolvedIdentity } from "@taskdesk/permissions";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import {
  parseReplayReceipt,
  replaceReplayedResponse,
  replayResultUnavailable,
  replayTimestamp,
} from "../middleware/replay-200";
import { z } from "../openapi";
import {
  assertTrackingEnabledForProject,
  TIME_TRACKING_FEATURE_KEY,
} from "./feature";
import { canSeeRatesAtProject, holds, identityOf } from "./http";
import { checkEntryDate } from "./logic";
import {
  backdateLimitDays,
  callerClock,
  type EntryRow,
  getEntriesByIds,
  getEntry,
  loadReachableProject,
  loadWorkItemTarget,
} from "./repository";
import {
  createEntryBody,
  timerStartBody,
  timerStopBody,
  updateEntryBody,
} from "./schema";

/** Fail-closed 409 for a malformed or unprovable time-tracking receipt; also the
 * `revalidateIdempotent200` unavailable oracle for the 201 create route. */
export function unavailableTimeEntryReplay(): never {
  replayResultUnavailable("time_entry_replay_result_unavailable");
}

const replayedMoney = z.strictObject({
  rateMinor: z.number().int().nullable(),
  currency: z.string().nullable(),
  costMinor: z.number().int().nullable(),
});

const replayedEntry = z.strictObject({
  id: z.string(),
  workspaceId: z.string(),
  projectId: z.string().optional(),
  workItemId: z.string().nullable(),
  workItemKey: z.string().nullable(),
  workItemTitle: z.string().nullable(),
  personId: z.string(),
  personName: z.string().nullable(),
  date: z.string(),
  minutes: z.number().int(),
  activityId: z.string(),
  activityName: z.string(),
  description: z.string().nullable(),
  billable: z.boolean(),
  source: z.enum(["manual", "timer", "timer_capped"]),
  needsReview: z.boolean(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
  rate: replayedMoney.optional(),
});

const replayedTimerStop = z.strictObject({
  entries: z.array(replayedEntry),
  capped: z.boolean(),
});

const replayedTimerState = z.strictObject({
  timer: z
    .strictObject({
      workspaceId: z.string(),
      projectId: z.string(),
      workItemId: z.string(),
      workItemKey: z.string().nullable(),
      workItemTitle: z.string().nullable(),
      activityId: z.string(),
      activityName: z.string(),
      description: z.string().nullable(),
      billable: z.boolean(),
      startedAt: replayTimestamp,
    })
    .nullable(),
  serverNow: replayTimestamp,
  capMinutes: z.number().int(),
});

async function parseJsonBody<T>(
  c: Context,
  schema: {
    safeParse(
      value: unknown,
    ): { success: true; data: T } | { success: false; error?: unknown };
  },
): Promise<T> {
  let value: unknown;
  try {
    value = await c.req.json();
  } catch {
    unavailableTimeEntryReplay();
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) unavailableTimeEntryReplay();
  return parsed.data;
}

/**
 * TC-4 replay authority: when the replayed request set a date that falls outside the workspace
 * backdating window, the caller must still hold `time_entry:log_backdated` now -- exactly the
 * authority the fresh write evaluated. Losing it answers what the write itself would answer.
 */
async function recheckBackdatedAuthority(
  c: Context,
  personId: string,
  workspaceId: string,
  date: string,
): Promise<void> {
  const clock = await callerClock(db, personId);
  const failure = checkEntryDate({
    date,
    today: clock.today,
    limitDays: await backdateLimitDays(db, workspaceId),
    canLogBackdated: false,
  });
  if (failure !== "too_old") return;
  if (!(await holds(c, "time_entry:log_backdated"))) {
    throw new HTTPException(422, { message: "date_too_old" });
  }
}

type ReplayedEntry = z.infer<typeof replayedEntry>;

/**
 * Preserve the parked response's historical fields. Later edits to minutes, description,
 * date or other mutable values must not leak into the replay; the only live re-projection
 * is rate visibility, which removes exactly the optional rate object `entryDto(..., false)`
 * would omit. When visibility survives, the receipt is returned untouched -- including its
 * original absence of rate data.
 */
function projectReceiptRates(
  receipt: ReplayedEntry,
  showRates: boolean,
): ReplayedEntry | Omit<ReplayedEntry, "rate"> {
  if (showRates) return receipt;
  const { rate: _rate, ...withoutRate } = receipt;
  return withoutRate;
}

/** Resolve the entry through live project reach. */
async function liveEntry(c: Context, entryId: string) {
  const identity = await identityOf(c);
  const row = await getEntry(identity, entryId);
  if (!row) throw new HTTPException(404, { message: "Time entry not found" });
  return { identity, row };
}

/**
 * Rate visibility for the project the RECEIPT describes, not the project a later edit moved
 * the entry to. The historical project must still be a non-empty id resolving inside the live
 * row's workspace through the caller's current reach; anything else fails closed by stripping
 * the optional rate object while preserving the receipt's non-financial history.
 */
async function receiptRateVisibility(
  identity: ResolvedIdentity,
  liveRow: EntryRow,
  receiptEntry: ReplayedEntry,
): Promise<boolean> {
  const receiptProjectId = receiptEntry.projectId;
  if (
    typeof receiptProjectId !== "string" ||
    receiptProjectId.trim() === "" ||
    receiptProjectId.includes("\u0000")
  )
    return false;
  const receiptProject = await loadReachableProject(
    db,
    identity,
    receiptProjectId,
  );
  if (!receiptProject || receiptProject.workspaceId !== liveRow.workspaceId)
    return false;
  return canSeeRatesAtProject(identity, liveRow.workspaceId, receiptProjectId);
}

/** `POST /time-entries` (201): live reach plus rate-visibility re-projection of the created entry. */
export async function revalidateCreateEntryReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableTimeEntryReplay;
  const body = await parseJsonBody(c, createEntryBody);
  const receipt = parseReplayReceipt(replayedEntry, replay, unavailable);
  const identity = await identityOf(c);
  const effectivePersonId = body.personId ?? identity.personId;
  if (
    body.personId !== undefined &&
    body.personId !== identity.personId &&
    !(await holds(c, "time_entry:update_any"))
  )
    throw new HTTPException(403, { message: "Insufficient permissions" });

  const target = await loadWorkItemTarget(
    db,
    identity,
    body.workspaceId,
    body.workItemId,
  );
  if (!target) throw new HTTPException(404, { message: "Work item not found" });
  await assertTrackingEnabledForProject(
    body.workspaceId,
    target.projectId,
    db,
    TIME_TRACKING_FEATURE_KEY,
  );

  const { identity: liveIdentity, row } = await liveEntry(c, receipt.id);
  if (
    row.workspaceId !== body.workspaceId ||
    row.personId !== effectivePersonId ||
    receipt.workspaceId !== body.workspaceId ||
    receipt.personId !== effectivePersonId
  )
    unavailable();
  await recheckBackdatedAuthority(c, row.personId, row.workspaceId, body.date);
  const showRates = await receiptRateVisibility(liveIdentity, row, receipt);
  replaceReplayedResponse(c, projectReceiptRates(receipt, showRates));
}

/** `PATCH /time-entries/{id}`: the same evidence, bound to the path entry the write edited. */
export async function revalidateUpdateEntryReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableTimeEntryReplay;
  const body = await parseJsonBody(c, updateEntryBody);
  const receipt = parseReplayReceipt(replayedEntry, replay, unavailable);
  const pathId = c.req.param("id");
  if (!pathId || receipt.id !== pathId) unavailable();
  const { identity, row } = await liveEntry(c, receipt.id);
  // The fresh PATCH refuses every edit of an already-closed entry, even when the patch omits
  // `date`; a submitted new date is then closed (or future-dated) on its own merits.
  await recheckBackdatedAuthority(c, row.personId, row.workspaceId, row.date);
  if (body.date !== undefined)
    await recheckBackdatedAuthority(
      c,
      row.personId,
      row.workspaceId,
      body.date,
    );
  const showRates = await receiptRateVisibility(identity, row, receipt);
  replaceReplayedResponse(c, projectReceiptRates(receipt, showRates));
}

/**
 * `POST /time-entries/timer/start`: the parked state is only served while the caller still
 * reaches the timer's work item -- the same target the write itself required.
 */
export async function revalidateTimerStartReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableTimeEntryReplay;
  const body = await parseJsonBody(c, timerStartBody);
  const receipt = parseReplayReceipt(replayedTimerState, replay, unavailable);
  if (!receipt.timer) unavailable();
  const timer = receipt.timer;
  if (
    timer.workItemId !== body.workItemId ||
    timer.workspaceId !== body.workspaceId
  )
    unavailable();
  const identity = await identityOf(c);
  const target = await loadWorkItemTarget(
    db,
    identity,
    body.workspaceId,
    body.workItemId,
  );
  if (!target) throw new HTTPException(404, { message: "Work item not found" });
  await assertTrackingEnabledForProject(
    body.workspaceId,
    target.projectId,
    db,
    TIME_TRACKING_FEATURE_KEY,
  );
}

/**
 * `POST /time-entries/timer/stop`: every recorded entry must still resolve through the caller's
 * live reach; the response is then re-projected row by row so revoked rate visibility strips
 * rate/cost while `capped` and the replay marker survive byte-identically.
 */
export async function revalidateTimerStopReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableTimeEntryReplay;
  const body = await parseJsonBody(c, timerStopBody);
  const receipt = parseReplayReceipt(replayedTimerStop, replay, unavailable);
  const ids = receipt.entries.map((entry) => entry.id);
  if (new Set(ids).size !== ids.length) unavailable();
  const identity = await identityOf(c);
  const rows = await getEntriesByIds(identity, ids);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const liveEntries: Array<{
    receiptEntry: (typeof receipt.entries)[number];
    row: (typeof rows)[number];
  }> = [];
  for (const receiptEntry of receipt.entries) {
    const row = byId.get(receiptEntry.id);
    if (!row) throw new HTTPException(404, { message: "Time entry not found" });
    if (
      row.workspaceId !== body.workspaceId ||
      row.workspaceId !== receiptEntry.workspaceId ||
      row.personId !== receiptEntry.personId
    )
      unavailable();
    liveEntries.push({ receiptEntry, row });
  }
  const entries = [];
  for (const { receiptEntry, row } of liveEntries) {
    entries.push(
      projectReceiptRates(
        receiptEntry,
        await receiptRateVisibility(identity, row, receiptEntry),
      ),
    );
  }
  replaceReplayedResponse(c, {
    entries,
    capped: receipt.capped,
  });
}
