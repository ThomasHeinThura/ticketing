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
} from "../middleware/replay-200";
import { z } from "../openapi";
import { requireServiceCatalogue } from "../service-management/common";
import { listReachOf } from "../utils/reach-filtered-list";
import {
  type AnnouncementReach,
  getAnnouncement,
  validateCreateAnnouncementTargets,
} from "./repository";
import { announcementSchema } from "./response";
import {
  createAnnouncementBody,
  updateAnnouncementBody,
  versionBody,
} from "./schema";

const replayNamedTargetSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
});

export const replayedAnnouncementSchema = z.strictObject({
  ...announcementSchema.shape,
  organisations: z.array(replayNamedTargetSchema),
  projects: z.array(replayNamedTargetSchema),
  startsAt: replayTimestamp,
  endsAt: replayTimestamp.nullable(),
  publishedAt: replayTimestamp.nullable(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export type ReplayedAnnouncement = z.infer<typeof replayedAnnouncementSchema>;

export function unavailableAnnouncementReplay(): never {
  replayResultUnavailable("announcement_replay_result_unavailable");
}

function receipt(value: unknown): ReplayedAnnouncement {
  return parseReplayReceipt(
    replayedAnnouncementSchema,
    value,
    unavailableAnnouncementReplay,
  );
}

async function reachIn(
  c: Context,
  workspaceId: string,
): Promise<AnnouncementReach> {
  const reach = listReachOf(c);
  const [live, any] = await Promise.all([
    reach.reachableProjectIds([workspaceId]),
    reach.reachableProjectIds([workspaceId], { includeDeleted: true }),
  ]);
  return { live, any };
}

function sameIdSet(
  left: readonly { id: string }[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  const ids = new Set(left.map((entry) => entry.id));
  return right.every((id) => ids.has(id));
}

function liveMatches(
  row: NonNullable<Awaited<ReturnType<typeof getAnnouncement>>>,
  body: ReplayedAnnouncement,
): boolean {
  return (
    row.id === body.id &&
    row.workspaceId === body.workspaceId &&
    row.title === body.title &&
    row.body === body.body &&
    row.severity === body.severity &&
    row.audience === body.audience &&
    sameJson(row.organisations, body.organisations) &&
    sameJson(row.projects, body.projects) &&
    timestampEqual(body.startsAt, new Date(row.startsAt)) &&
    (row.endsAt === null
      ? body.endsAt === null
      : body.endsAt !== null &&
        timestampEqual(body.endsAt, new Date(row.endsAt))) &&
    (row.publishedAt === null
      ? body.publishedAt === null
      : body.publishedAt !== null &&
        timestampEqual(body.publishedAt, new Date(row.publishedAt))) &&
    row.version === body.version &&
    row.reachesAudience === body.reachesAudience &&
    timestampEqual(body.createdAt, new Date(row.createdAt)) &&
    timestampEqual(body.updatedAt, new Date(row.updatedAt))
  );
}

async function requireLiveAnnouncement(
  c: Context,
  body: ReplayedAnnouncement,
  reach?: AnnouncementReach,
) {
  await requireServiceCatalogue(body.workspaceId);
  const live = await getAnnouncement(
    body.id,
    body.workspaceId,
    reach ?? (await reachIn(c, body.workspaceId)),
  );
  if (!live)
    throw new HTTPException(404, { message: "Announcement not found" });
  if (!liveMatches(live, body)) unavailableAnnouncementReplay();
}

function instantMatches(serialized: string, value: Date): boolean {
  return timestampEqual(serialized, value);
}

export function createdAnnouncementReceiptMatches(
  input: z.infer<typeof createAnnouncementBody>,
  body: ReplayedAnnouncement,
): boolean {
  const organisationIds =
    input.audience === "organisations"
      ? [...new Set(input.organisationIds)]
      : [];
  const projectIds =
    input.audience === "projects" ? [...new Set(input.projectIds)] : [];
  return (
    body.workspaceId === input.workspaceId &&
    body.title === utf8StoredForm(input.title) &&
    body.body === utf8StoredForm(input.body) &&
    body.severity === input.severity &&
    body.audience === input.audience &&
    sameIdSet(body.organisations, organisationIds) &&
    sameIdSet(body.projects, projectIds) &&
    (input.startsAt === undefined ||
      instantMatches(body.startsAt, input.startsAt)) &&
    (input.endsAt === undefined
      ? body.endsAt === null
      : input.endsAt === null
        ? body.endsAt === null
        : instantMatches(body.endsAt ?? "", input.endsAt)) &&
    body.publishedAt === null &&
    body.version === 1
  );
}

export function updatedAnnouncementReceiptMatches(
  input: z.infer<typeof updateAnnouncementBody>,
  body: ReplayedAnnouncement,
  id: string,
  workspaceId: string,
): boolean {
  if (
    body.id !== id ||
    body.workspaceId !== workspaceId ||
    body.version !== input.version + 1
  )
    return false;
  if (input.title !== undefined && body.title !== utf8StoredForm(input.title))
    return false;
  if (input.body !== undefined && body.body !== utf8StoredForm(input.body))
    return false;
  if (input.severity !== undefined && body.severity !== input.severity)
    return false;
  if (input.audience !== undefined && body.audience !== input.audience)
    return false;
  if (
    input.organisationIds !== undefined &&
    body.audience === "organisations" &&
    !sameIdSet(body.organisations, [...new Set(input.organisationIds)])
  )
    return false;
  if (
    input.projectIds !== undefined &&
    body.audience === "projects" &&
    !sameIdSet(body.projects, [...new Set(input.projectIds)])
  )
    return false;
  if (body.audience !== "organisations" && body.organisations.length > 0)
    return false;
  if (body.audience !== "projects" && body.projects.length > 0) return false;
  if (
    input.startsAt !== undefined &&
    !instantMatches(body.startsAt, input.startsAt)
  )
    return false;
  if (
    input.endsAt !== undefined &&
    (input.endsAt === null
      ? body.endsAt !== null
      : body.endsAt === null || !instantMatches(body.endsAt, input.endsAt))
  )
    return false;
  return true;
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createAnnouncementBody,
    unavailableAnnouncementReplay,
  );
  const body = receipt(value);
  await requireServiceCatalogue(input.workspaceId);
  const reach = await reachIn(c, input.workspaceId);
  await validateCreateAnnouncementTargets(input, reach);
  if (!createdAnnouncementReceiptMatches(input, body))
    unavailableAnnouncementReplay();
  await requireLiveAnnouncement(c, body, reach);
}

async function validateUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateAnnouncementBody,
    unavailableAnnouncementReplay,
  );
  const body = receipt(value);
  if (
    !updatedAnnouncementReceiptMatches(
      input,
      body,
      c.req.param("id") ?? "",
      c.get("workspaceId") as string,
    )
  )
    unavailableAnnouncementReplay();
  await requireLiveAnnouncement(c, body);
}

async function validatePublishLike(
  c: Context,
  value: unknown,
  published: boolean,
) {
  const input = await parseReplayBody(
    c,
    versionBody,
    unavailableAnnouncementReplay,
  );
  const body = receipt(value);
  if (
    body.id !== (c.req.param("id") ?? "") ||
    body.workspaceId !== (c.get("workspaceId") as string) ||
    (body.publishedAt !== null) !== published ||
    (body.version !== input.version && body.version !== input.version + 1)
  )
    unavailableAnnouncementReplay();
  await requireLiveAnnouncement(c, body);
}

export const revalidateCreateAnnouncementReplay = revalidateIdempotent200(
  unavailableAnnouncementReplay,
  validateCreate,
);
export const revalidateUpdateAnnouncementReplay = revalidateIdempotent200(
  unavailableAnnouncementReplay,
  validateUpdate,
);
export const revalidatePublishAnnouncementReplay = revalidateIdempotent200(
  unavailableAnnouncementReplay,
  (c, value) => validatePublishLike(c, value, true),
);
export const revalidateUnpublishAnnouncementReplay = revalidateIdempotent200(
  unavailableAnnouncementReplay,
  (c, value) => validatePublishLike(c, value, false),
);
