import { client } from "@taskdesk/libs";
import { HttpError } from "@/lib/http-error";

/** `PUT /api/projects/{projectId}/states/{stateId}/archive` (PR-17 / ADR 0011): archive one
 * of a project's concrete states. Returns the project's remaining active states. */
export default async function archiveProjectState({
  projectId,
  stateId,
}: {
  projectId: string;
  stateId: string;
}) {
  const response = await client.projects[":projectId"].states[
    ":stateId"
  ].archive.$put({
    param: { projectId, stateId },
  });
  if (!response.ok) {
    throw new HttpError(response.status, await response.text());
  }
  return response.json();
}
