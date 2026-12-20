import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import { getActiveStaffPerson } from "../instance/users/repository";
import {
  parseReplayBody,
  parseReplayReceipt,
  replayResultUnavailable,
  revalidateIdempotent200,
  utf8StoredForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { workspaceWriteAccess } from "./reach.repository";
import {
  createCustomerOrganisationBody,
  customerOrganisationStatusBody,
  patchCustomerOrganisationBody,
} from "./schema";
import { readOrganisationManagerSettings } from "./settings.repository";
import { readReachedOrganisationProfiles } from "./workspace.repository";

const workspaceProfileReplaySchema = z.strictObject({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  active: z.boolean(),
  portalAccess: z.boolean(),
  defaultCustomerVisibility: z.enum(["private", "organisation"]),
  profileEtag: z.string(),
});
export const replayedCustomerOrganisationSchema = z.strictObject({
  data: workspaceProfileReplaySchema,
});
export type ReplayedCustomerOrganisation = z.infer<
  typeof workspaceProfileReplaySchema
>;

export function unavailableCustomerOrganisationReplay(): never {
  replayResultUnavailable("customer_organisation_replay_result_unavailable");
}

function receipt(value: unknown): ReplayedCustomerOrganisation {
  return parseReplayReceipt(
    replayedCustomerOrganisationSchema,
    value,
    unavailableCustomerOrganisationReplay,
  ).data;
}

function profileMatches(
  row: {
    id: string;
    key: string;
    name: string;
    active: boolean;
    portalAccess: boolean;
    defaultCustomerVisibility: "private" | "organisation";
    profileEtag: string;
  },
  body: ReplayedCustomerOrganisation,
): boolean {
  return (
    row.id === body.id &&
    row.key === body.key &&
    row.name === body.name &&
    row.active === body.active &&
    row.portalAccess === body.portalAccess &&
    row.defaultCustomerVisibility === body.defaultCustomerVisibility &&
    row.profileEtag === body.profileEtag
  );
}

async function requireActiveStaff(c: Context) {
  const [person] = await getActiveStaffPerson(c.get("userId") as string);
  if (!person) throw new HTTPException(403, { message: "Forbidden" });
}

async function requireLiveProfile(
  c: Context,
  body: ReplayedCustomerOrganisation,
  activeStaffValidated = false,
) {
  if (!activeStaffValidated) await requireActiveStaff(c);
  const workspaceId = c.req.param("workspaceId") ?? "";
  const profiles = await readReachedOrganisationProfiles(workspaceId);
  const live = profiles.find((profile) => profile.id === body.id);
  if (!live)
    throw new HTTPException(404, { message: "Organisation not found" });
  const access = await workspaceWriteAccess(db, workspaceId, body.id);
  if (access === "not_found")
    throw new HTTPException(404, { message: "Organisation not found" });
  if (access === "shared")
    throw new HTTPException(403, { message: "managed_by_instance_admin" });
  if (!profileMatches(live, body)) unavailableCustomerOrganisationReplay();
}

export function createdOrganisationReceiptMatches(
  input: z.infer<typeof createCustomerOrganisationBody>,
  body: ReplayedCustomerOrganisation,
): boolean {
  return (
    body.name === utf8StoredForm(input.name) &&
    body.key === input.key &&
    body.defaultCustomerVisibility === input.defaultCustomerVisibility &&
    body.active === true &&
    body.portalAccess === false
  );
}

export function patchedOrganisationReceiptMatches(
  input: z.infer<typeof patchCustomerOrganisationBody>,
  body: ReplayedCustomerOrganisation,
  id: string,
): boolean {
  if (body.id !== id) return false;
  if (input.name !== undefined && body.name !== utf8StoredForm(input.name))
    return false;
  if (input.key !== undefined && body.key !== input.key) return false;
  if (
    input.defaultCustomerVisibility !== undefined &&
    body.defaultCustomerVisibility !== input.defaultCustomerVisibility
  )
    return false;
  return true;
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createCustomerOrganisationBody,
    unavailableCustomerOrganisationReplay,
  );
  const body = receipt(value);
  await requireActiveStaff(c);
  if (!(await readOrganisationManagerSettings(db)).mayCreate)
    throw new HTTPException(403, {
      message: "workspace_organisation_create_disabled",
    });
  if (!createdOrganisationReceiptMatches(input, body))
    unavailableCustomerOrganisationReplay();
  await requireLiveProfile(c, body, true);
}

async function validatePatch(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    patchCustomerOrganisationBody,
    unavailableCustomerOrganisationReplay,
  );
  const body = receipt(value);
  if (!patchedOrganisationReceiptMatches(input, body, c.req.param("id") ?? ""))
    unavailableCustomerOrganisationReplay();
  await requireLiveProfile(c, body);
}

async function validateStatus(c: Context, value: unknown, active: boolean) {
  await parseReplayBody(
    c,
    customerOrganisationStatusBody,
    unavailableCustomerOrganisationReplay,
  );
  const body = receipt(value);
  if (body.id !== (c.req.param("id") ?? "") || body.active !== active)
    unavailableCustomerOrganisationReplay();
  await requireLiveProfile(c, body);
}

export const revalidateCreateCustomerOrganisationReplay =
  revalidateIdempotent200(
    unavailableCustomerOrganisationReplay,
    validateCreate,
    201,
  );
export const revalidatePatchCustomerOrganisationReplay =
  revalidateIdempotent200(unavailableCustomerOrganisationReplay, validatePatch);
export const revalidateSuspendCustomerOrganisationReplay =
  revalidateIdempotent200(unavailableCustomerOrganisationReplay, (c, value) =>
    validateStatus(c, value, false),
  );
export const revalidateUnsuspendCustomerOrganisationReplay =
  revalidateIdempotent200(unavailableCustomerOrganisationReplay, (c, value) =>
    validateStatus(c, value, true),
  );
