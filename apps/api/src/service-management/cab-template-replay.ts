import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  parseReplayReceipt,
  replaceReplayedResponse,
  replayResultUnavailable,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import { APPROVED_TEMPLATE_KEY } from "./cab-template";
import {
  listReachableLiveProjectIds,
  loadCabWorkflowReplayState,
} from "./cab-template.repository";
import { applyCabTemplateBody } from "./schema";

function unavailableCabTemplateReplay(): never {
  replayResultUnavailable("cab_template_replay_result_unavailable");
}

const namedProject = z.strictObject({ id: z.string(), name: z.string() });

const replayedCabTemplateResult = z.strictObject({
  workflowId: z.string(),
  versionNumber: z.number().int(),
  alreadyApplied: z.boolean(),
  approvedStateTemplateId: z.string(),
  changeTypeIds: z.array(z.string()),
  adoptedProjectIds: z.array(z.string()),
  unadoptedProjects: z.array(namedProject),
});

/**
 * Read-only revalidation of a parked `POST /change-cab-template` replay. The write adopted the
 * Approved state into projects the caller reached at the time; the replay re-proves that reach
 * for every requested target (404 `project_not_found` when revoked, exactly like an absent or
 * archived target), re-proves the CAB workflow and Approved template still exist, and re-filters
 * `unadoptedProjects`
 * through the caller's current reach so the parked response can never disclose an out-of-reach
 * project name even though it was inside reach when first served.
 */
export async function revalidateApplyCabTemplateReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableCabTemplateReplay;
  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    unavailable();
  }
  const body = applyCabTemplateBody.safeParse(rawBody);
  if (!body.success) unavailable();
  const input = body.data;

  const receipt = parseReplayReceipt(
    replayedCabTemplateResult,
    replay,
    unavailable,
  );

  const session = c.get("session") as {
    impersonatedBy?: string | null;
  } | null;
  const identity = await resolveRequestIdentity({
    userId: c.get("userId") as string,
    apiKey: c.get("apiKey"),
    impersonatedBy: session?.impersonatedBy,
  });
  if (!identity) throw new HTTPException(403, { message: "Forbidden" });

  const workspaceId = input.workspaceId;
  if (receipt.adoptedProjectIds.some((id) => !input.projectIds.includes(id)))
    unavailable();

  const reachableIds = await listReachableLiveProjectIds(identity, workspaceId);
  if (input.projectIds.some((id) => !reachableIds.has(id))) {
    throw new HTTPException(404, { message: "project_not_found" });
  }

  const state = await loadCabWorkflowReplayState(
    workspaceId,
    receipt.workflowId,
    APPROVED_TEMPLATE_KEY,
  );
  if (
    !state?.published ||
    state.approvedTemplateId !== receipt.approvedStateTemplateId ||
    state.approvedTemplateArchived
  )
    unavailable();

  replaceReplayedResponse(c, {
    ...receipt,
    unadoptedProjects: receipt.unadoptedProjects.filter((project) =>
      reachableIds.has(project.id),
    ),
  });
}
