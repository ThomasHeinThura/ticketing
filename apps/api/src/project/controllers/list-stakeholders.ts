import db from "../../database";
import {
  listProjectStakeholderRows,
  type ProjectResourcePage,
} from "../repository";
import { requireActiveProject } from "../require-active-project";

async function listStakeholders(
  projectId: string,
  workspaceId: string,
  page?: ProjectResourcePage,
) {
  await requireActiveProject(projectId, workspaceId, { allowArchived: true });
  return listProjectStakeholderRows(db, projectId, page);
}

export default listStakeholders;
