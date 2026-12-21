import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { portalForHost } from "../auth";
import { requireCurrentInstanceAdmin } from "../instance/require-instance-admin";
import {
  parseReplayBody,
  replayResultUnavailable,
  revalidateIdempotent200,
  sameJson,
  utf8StoredJsonForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import {
  terminologyMutationBodySchema,
  terminologyOverrideSchema,
} from "./schema";
import { listTerminologyOverrides, terminologyEtag } from "./service";

export const replayedTerminologyOverrideSchema = z.strictObject(
  terminologyOverrideSchema.shape,
);
export const replayedTerminologyAdminSchema = z.strictObject({
  overrides: z.array(replayedTerminologyOverrideSchema),
  etag: z.string(),
});
export type ReplayedTerminologyAdmin = z.infer<
  typeof replayedTerminologyAdminSchema
>;

export function unavailableTerminologyReplay(): never {
  replayResultUnavailable("terminology_replay_result_unavailable");
}

type MutationInput = z.infer<typeof terminologyMutationBodySchema>;

function overrideMatches(
  rows: ReplayedTerminologyAdmin["overrides"],
  input: MutationInput,
  scope: "instance" | "workspace",
  workspaceId: string | null,
): boolean {
  const row = rows.find(
    (entry) =>
      entry.scope === scope &&
      entry.workspaceId === workspaceId &&
      entry.audience === input.override.audience &&
      entry.termKey === input.override.termKey &&
      entry.locale === input.override.locale,
  );
  if (input.override.forms === null) return row === undefined;
  return (
    row !== undefined &&
    sameJson(row.forms, utf8StoredJsonForm(input.override.forms))
  );
}

export function terminologyReceiptMatches(
  input: MutationInput,
  receipt: ReplayedTerminologyAdmin,
  scope: "instance" | "workspace",
  workspaceId: string | null,
): boolean {
  if (receipt.etag !== terminologyEtag(receipt.overrides)) return false;
  return overrideMatches(receipt.overrides, input, scope, workspaceId);
}

async function validateInstanceTerminology(c: Context, value: unknown) {
  if (portalForHost(c.req.header("host")) !== "agent")
    throw new HTTPException(404, { message: "Not found" });
  await requireCurrentInstanceAdmin(c, "PUT", "/api/instance/terminology");
  const identity = await resolveRequestIdentity({ userId: c.get("userId") });
  if (identity?.side !== "staff")
    throw new HTTPException(403, { message: "Forbidden" });
  const input = await parseReplayBody(
    c,
    terminologyMutationBodySchema,
    unavailableTerminologyReplay,
  );
  const parsed = replayedTerminologyAdminSchema.safeParse(value);
  if (!parsed.success) unavailableTerminologyReplay();
  if (!terminologyReceiptMatches(input, parsed.data, "instance", null))
    unavailableTerminologyReplay();
  const live = await listTerminologyOverrides({ scope: "instance" });
  if (terminologyEtag(live) !== parsed.data.etag)
    unavailableTerminologyReplay();
}

export const revalidateInstanceTerminologyReplay = revalidateIdempotent200(
  unavailableTerminologyReplay,
  validateInstanceTerminology,
);

function canonicalOverrideRows(
  rows: ReplayedTerminologyAdmin["overrides"],
): ReplayedTerminologyAdmin["overrides"] {
  return [...rows].sort((left, right) =>
    [
      left.scope,
      left.workspaceId ?? "",
      left.audience,
      left.termKey,
      left.locale,
      JSON.stringify(left.forms),
    ]
      .join("\u0000")
      .localeCompare(
        [
          right.scope,
          right.workspaceId ?? "",
          right.audience,
          right.termKey,
          right.locale,
          JSON.stringify(right.forms),
        ].join("\u0000"),
      ),
  );
}

async function validateWorkspaceTerminology(c: Context, value: unknown) {
  if (portalForHost(c.req.header("host")) !== "agent")
    throw new HTTPException(404, { message: "Not found" });
  const workspaceId = c.req.param("workspaceId") ?? "";
  const identity = await resolveRequestIdentity({ userId: c.get("userId") });
  if (identity?.side !== "staff")
    throw new HTTPException(403, { message: "Forbidden" });
  const input = await parseReplayBody(
    c,
    terminologyMutationBodySchema,
    unavailableTerminologyReplay,
  );
  const parsed = replayedTerminologyAdminSchema.safeParse(value);
  if (!parsed.success) unavailableTerminologyReplay();
  if (!terminologyReceiptMatches(input, parsed.data, "workspace", workspaceId))
    unavailableTerminologyReplay();
  const live = await listTerminologyOverrides({
    scope: "workspace",
    workspaceId,
  });
  if (
    terminologyEtag(live) !== parsed.data.etag ||
    !sameJson(
      canonicalOverrideRows(live),
      canonicalOverrideRows(parsed.data.overrides),
    )
  )
    unavailableTerminologyReplay();
}

export const revalidateWorkspaceTerminologyReplay = revalidateIdempotent200(
  unavailableTerminologyReplay,
  validateWorkspaceTerminology,
);
