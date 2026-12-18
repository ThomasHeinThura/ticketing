import db from "../../database";
import {
  listProjectPrerequisiteRows,
  type ProjectResourcePage,
} from "../repository";
import { requireActiveProject } from "../require-active-project";

async function listPrerequisites(
  projectId: string,
  workspaceId: string,
  page?: ProjectResourcePage,
) {
  await requireActiveProject(projectId, workspaceId, { allowArchived: true });
  return listProjectPrerequisiteRows(db, projectId, page);
}

export default listPrerequisites;
