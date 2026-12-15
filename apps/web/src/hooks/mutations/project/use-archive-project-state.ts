import { useMutation } from "@tanstack/react-query";
import archiveProjectState from "@/fetchers/project/archive-project-state";

function useArchiveProjectState() {
  return useMutation({
    mutationFn: (
      variables: Parameters<typeof archiveProjectState>[0] & {
        workspaceId: string;
      },
    ) => archiveProjectState(variables),
    meta: {
      audits: {
        targets: ({
          workspaceId,
          projectId,
        }: {
          workspaceId: string;
          projectId: string;
        }) => [
          {
            kind: "entity" as const,
            type: "project" as const,
            id: projectId,
            scope: { kind: "project" as const, workspaceId, projectId },
          },
        ],
      },
    },
  });
}

export default useArchiveProjectState;
