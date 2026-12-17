import db from "../../database";
import {
  listProjectDocumentLinkRows,
  type ProjectResourcePage,
} from "../repository";
import { requireActiveProject } from "../require-active-project";

async function listDocumentLinks(
  projectId: string,
  workspaceId: string,
  page?: ProjectResourcePage,
) {
  await requireActiveProject(projectId, workspaceId, { allowArchived: true });
  return listProjectDocumentLinkRows(db, projectId, page);
}

export default listDocumentLinks;
