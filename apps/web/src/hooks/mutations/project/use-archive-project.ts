import { useMutation, useQueryClient } from "@tanstack/react-query";
import { pageKeys } from "@/fetchers/pages";
import archiveProject from "@/fetchers/project/archive-project";
import { projectOverviewKeys } from "@/fetchers/project/overview-read";

function useArchiveProject() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: archiveProject,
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

export default useArchiveProject;
