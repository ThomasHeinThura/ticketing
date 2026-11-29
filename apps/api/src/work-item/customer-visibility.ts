import { HTTPException } from "hono/http-exception";
import type { Executor } from "../database/executor";
import { projectFeatureEnabled } from "../feature-flag/enforce";
import { isFromForcePrivateRequestType } from "./repository";

/**
 * `CP-16`: staff may share an item with the customer organisation only where customers can see
 * it at all. 422 when the project's customer portal is off or the item came from a request type
 * that forces its requests private. Unsharing is never blocked. `workItemId` is `null` for an
 * item being created (it has no request type yet).
 */
export async function assertCustomerShareable(
  executor: Executor,
  projectId: string,
  workItemId: string | null,
): Promise<void> {
  if (
    !(await projectFeatureEnabled(
      "feature.customer_portal",
      projectId,
      executor,
    ))
  )
    throw new HTTPException(422, {
      message: "The customer portal is off for this project.",
    });
  if (workItemId && (await isFromForcePrivateRequestType(executor, workItemId)))
    throw new HTTPException(422, {
      message: "This request type keeps its requests private.",
    });
}
