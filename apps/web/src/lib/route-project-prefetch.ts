import type { QueryClient } from "@tanstack/react-query";
import { projectsOptions } from "@/hooks/queries/project/use-get-projects";
import { workspacesOptions } from "@/hooks/queries/workspace/use-get-workspaces";
import { getActiveOrganizationId } from "@/lib/session-active-organization-id";

async function ensureFreshProjectList(
  queryClient: QueryClient,
  options: ReturnType<typeof projectsOptions>,
) {
  if (queryClient.getQueryState(options.queryKey)?.isInvalidated) {
    return queryClient.fetchQuery(options);
  }
  return queryClient.ensureQueryData(options);
}

export async function resolveRouteProject(
  queryClient: QueryClient,
  session: { session?: unknown } | null | undefined,
  projectKey: string,
) {
  const workspaceId = getActiveOrganizationId(session);
  if (!workspaceId) return;
  const workspaces = await queryClient.ensureQueryData(workspacesOptions());
  if (!workspaces.some((workspace) => workspace.id === workspaceId)) return;
  const projects = await ensureFreshProjectList(
    queryClient,
    projectsOptions(workspaceId),
  );
  const activeProject = projects?.find(
    (candidate) => candidate.slug === projectKey,
  );
  if (activeProject) return { project: activeProject, workspaceId };

  const projectsWithArchived = await ensureFreshProjectList(
    queryClient,
    projectsOptions(workspaceId, true),
  );
  const archivedProject = projectsWithArchived?.find(
    (candidate) =>
      candidate.slug === projectKey && candidate.deletedAt === null,
  );
  if (archivedProject) return { project: archivedProject, workspaceId };
}
