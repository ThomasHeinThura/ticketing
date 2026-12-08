import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { policyShadowEnabled } from "../permissions/shadow-config";
import {
  hasMatchedRowScopedCapabilityPolicy,
  setShadowLegacyAuthorization,
} from "../permissions/shadow-context";
import {
  findWorkspaceDeniedAsset,
  findWorkspaceReachableAsset,
} from "./access-lookups.repository";
import { callerReach } from "./caller-reach";
import { markReach } from "./reach-mark";
import { rejectNulByte } from "./reject-nul-byte";

export type ReachableAsset = {
  id: string;
  objectKey: string;
  mimeType: string;
  filename: string;
  workspaceId: string;
  projectId: string;
};

/**
 * Loads a stored asset for `GET /api/asset/{id}`, requiring a real
 * credential and folding the workspace-reach check into the same query as
 * the existence lookup.
 *
 * Every caller must present a credential. TaskDesk has no anonymous asset
 * read path: the inherited kaneo branch that returned early for assets of a
 * public project was removed with `project.is_public` in issue #6.
 * `authGuard` populates `userId` (and `apiKey` for key callers); if `userId` is missing,
 * `loadReachableAsset` throws 401 before any row is read.
 *
 * #317 S1/S4 (follow-up to #307's S3/S4): this used to run as two steps --
 * fetch the asset row by id alone, then a separate `validateWorkspaceAccess`
 * call remapping its 403 to 404. That left both an existence oracle (closed
 * by #338's S3 round: the remap already masked a foreign asset as "not
 * found") and a timing/query-count residue (an other-tenant id cost three
 * queries against a missing id's one, #338's own S1 finding). Folding
 * `reachableWorkspacePredicate` (`workspace-access-middleware.ts`, exported
 * for exactly this reuse) into the row query itself removes the residue the
 * same way #307/#338's `lookupWorkspaceId` already does for every resource
 * that middleware covers: "missing" and "out of reach" are now the same
 * null row from the same single round trip.
 */
export async function loadReachableAsset(
  c: Context,
  id: string,
): Promise<ReachableAsset> {
  const userId = c.get("userId") as string | undefined;
  if (!userId) {
    throw new HTTPException(401, { message: "Unauthorized" });
  }
  const apiKeyId = (c.get("apiKey") as { id?: string } | undefined)?.id;
  // Resolved before the row lookup so a missing asset and an unreachable one do the same
  // identity work (`rbac.md`: the reach check is always executed, never short-circuited).
  const reach = await callerReach(c, userId);

  const workspaceReachableAsset = await findWorkspaceReachableAsset(
    id,
    userId,
    apiKeyId,
  );

  let asset: ReachableAsset | undefined = workspaceReachableAsset;
  let outOfProjectReach = false;
  if (asset) {
    if (!(await reach.reaches(asset))) {
      asset = undefined;
      outOfProjectReach = true;
    }
  }

  if (!asset) {
    if (outOfProjectReach) setShadowLegacyAuthorization(c, "denied");
    if (
      !outOfProjectReach &&
      policyShadowEnabled &&
      (await hasMatchedRowScopedCapabilityPolicy(c))
    ) {
      // Evidence-only lookup for this exact asset route. Keep the native 404
      // unless a live, non-orphaned row is proven to have failed the same reach
      // predicate used by the primary load above.
      try {
        const deniedAsset = await findWorkspaceDeniedAsset(
          id,
          userId,
          apiKeyId,
        );
        if (deniedAsset) {
          setShadowLegacyAuthorization(c, "denied");
          c.set("workspaceId", deniedAsset.workspaceId);
          c.set("workspaceIdSource", "row");
        }
      } catch {
        // Observer failure leaves the native masked response untouched.
      }
    }
    throw new HTTPException(404, { message: "Asset not found" });
  }

  // The handler uses this persisted row scope for its existing capability gate. Do not
  // mark the full legacy decision here: the route records `allowed` only after that gate.
  if (policyShadowEnabled) {
    c.set("workspaceId", asset.workspaceId);
    c.set("workspaceIdSource", "row");
  }
  return asset;
}

/**
 * Route middleware for `GET /api/asset/{id}`: loads the asset through `loadReachableAsset`
 * (credential, workspace reach and PROJECT reach in one place) and hands the row to the
 * handler. Carries the reach mark `tests/permissions/project-reach-guard.test.ts` reads.
 */
export const requireAssetProjectReach = markReach(
  async (c: Context, next: Next) => {
    const id = c.req.param("id") ?? "";
    // #281 sweep: a NUL byte would otherwise 500 instead of a clean 400.
    rejectNulByte(id, "Asset id");
    c.set("reachableAsset", await loadReachableAsset(c, id));
    return next();
  },
  { projectReach: true },
);
