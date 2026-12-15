import { client } from "@taskdesk/libs";
import { HttpError } from "@/lib/http-error";

/** `GET /api/projects/{projectId}/states`: the active states in project order, including
 * states with no work items, which are the board's columns (`VW-8`). Pass
 * `{ includeArchived: true }` only for historical audit lookups. */
export default async function getProjectStates(
  projectId: string,
  options?: { includeArchived?: boolean },
) {
  const response = await client.projects[":projectId"].states.$get({
    param: { projectId },
    query: options?.includeArchived ? { includeArchived: "true" } : {},
  });
  if (!response.ok) {
    throw new HttpError(response.status, "Failed to fetch project states");
  }
  return response.json();
}
