import { client } from "@taskdesk/libs";
import { HttpError } from "@/lib/http-error";

/** `PUT /api/project/{id}/unarchive`: returns an archived project to the default list. */
async function unarchiveProject({ id }: { id: string }) {
  const response = await client.project[":id"].unarchive.$put({
    param: { id },
  });
  if (!response.ok) {
    throw new HttpError(response.status, "Failed to unarchive project");
  }
  return response.json();
}

export default unarchiveProject;
