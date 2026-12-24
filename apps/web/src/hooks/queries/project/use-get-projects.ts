import { useQuery } from "@tanstack/react-query";
import getProjects from "@/fetchers/project/get-projects";

type Projects = Awaited<ReturnType<typeof getProjects>>;

export function projectsOptions(
  workspaceId: string,
  archived?: boolean,
  deleted?: boolean,
) {
  return {
    queryKey: ["projects", workspaceId, archived, deleted],
    queryFn: () =>
      getProjects({
        workspaceId,
        includeArchived: archived ? "true" : undefined,
        includeDeleted: deleted ? "true" : undefined,
      }),
  };
}

function useGetProjects<TSelected = Projects>(
  {
    workspaceId,
    includeArchived,
    includeDeleted,
    refetchInterval,
    refetchIntervalInBackground,
  }: {
    workspaceId: string;
    includeArchived?: boolean;
    includeDeleted?: boolean;
    refetchInterval?: number | false;
    refetchIntervalInBackground?: boolean;
  },
  enabled = true,
  select?: (projects: Projects) => TSelected,
) {
  // `false` and an omitted flag send the same request, so they share one cache entry (the key
  // `lib/work-list-prefetch.ts` also writes) instead of fetching the list twice on one screen.
  const archived = includeArchived ? true : undefined;
  const deleted = includeDeleted ? true : undefined;
  return useQuery({
    ...projectsOptions(workspaceId, archived, deleted),
    enabled: Boolean(workspaceId) && enabled,
    refetchInterval,
    refetchIntervalInBackground,
    select,
  });
}

export default useGetProjects;
