import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  type ApplySlaOpenInput,
  applySlaPoliciesToOpenItems,
} from "@/fetchers/sla-policy";
import { reportKeys } from "@/hooks/queries/report";

export function useApplySlaOpen(workspaceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      input,
      options,
    }: {
      input: ApplySlaOpenInput;
      options?: { idempotencyKey?: string; signal?: AbortSignal };
    }) => applySlaPoliciesToOpenItems(input, options),
    // A write that failed or was cancelled may still have committed, so it invalidates too.
    onSettled: (result, _error, variables) => {
      if (variables.input.dryRun || result?.appliedCount === 0) return;
      void queryClient.invalidateQueries({
        queryKey: reportKeys.all(workspaceId),
      });
      void queryClient.invalidateQueries({
        queryKey: ["sla-policies", workspaceId],
      });
      void queryClient.invalidateQueries({ queryKey: ["work-items", "sla"] });
    },
  });
}
