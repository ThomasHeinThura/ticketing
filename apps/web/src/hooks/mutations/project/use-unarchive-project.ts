import { useMutation, useQueryClient } from "@tanstack/react-query";
import { projectOverviewKeys } from "@/fetchers/project/overview-read";
import unarchiveProject from "@/fetchers/project/unarchive-project";

function useUnarchiveProject() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: unarchiveProject,
    onSuccess: async (project) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["projects"] }),
        queryClient.invalidateQueries({ queryKey: ["project", project.id] }),
        queryClient.invalidateQueries({ queryKey: projectOverviewKeys.all }),
        queryClient.invalidateQueries({ queryKey: ["project-key"] }),
      ]);
    },
  });
}

export default useUnarchiveProject;
