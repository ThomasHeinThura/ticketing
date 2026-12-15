import { useMutation, useQueryClient } from "@tanstack/react-query";
import { pageKeys } from "@/fetchers/pages";
import { projectOverviewKeys } from "@/fetchers/project/overview-read";
import unarchiveProject from "@/fetchers/project/unarchive-project";

function useUnarchiveProject() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: unarchiveProject,
    onSuccess: async (project) => {
      queryClient.removeQueries({ queryKey: pageKeys.all, type: "inactive" });
      queryClient.removeQueries({
        queryKey: ["projects"],
        type: "inactive",
      });
      queryClient.removeQueries({
        queryKey: ["project", project.id],
        type: "inactive",
      });
      queryClient.removeQueries({
        queryKey: ["project-key"],
        type: "inactive",
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["projects"] }),
        queryClient.invalidateQueries({ queryKey: ["project", project.id] }),
        queryClient.invalidateQueries({ queryKey: projectOverviewKeys.all }),
        queryClient.invalidateQueries({ queryKey: ["project-key"] }),
        queryClient.invalidateQueries({ queryKey: pageKeys.all }),
      ]);
    },
  });
}

export default useUnarchiveProject;
