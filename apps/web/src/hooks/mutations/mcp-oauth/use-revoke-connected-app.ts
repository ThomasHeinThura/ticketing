import { useMutation, useQueryClient } from "@tanstack/react-query";
import { revokeConnectedApp } from "@/fetchers/mcp-oauth";

function useRevokeConnectedApp() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => revokeConnectedApp(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["connected-apps"] });
    },
  });
}

export default useRevokeConnectedApp;
