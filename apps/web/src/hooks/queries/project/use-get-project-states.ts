import { useQuery } from "@tanstack/react-query";
import getProjectStates from "@/fetchers/project/get-project-states";

export default function useGetProjectStates(
  projectId: string | undefined,
  enabled = true,
  options?: { includeArchived?: boolean },
) {
  const includeArchived = Boolean(options?.includeArchived);
  return useQuery({
    queryKey: includeArchived
      ? ["projects", projectId, "states", { includeArchived: true }]
      : ["projects", projectId, "states"],
    queryFn: () => getProjectStates(projectId as string, { includeArchived }),
    enabled: Boolean(projectId) && enabled,
  });
}
