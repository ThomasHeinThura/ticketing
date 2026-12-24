import { useMutation, useQueryClient } from "@tanstack/react-query";
import clearNotifications from "@/fetchers/notification/clear-notifications";

function useClearNotifications() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: clearNotifications,
    onSuccess: () => {
      // Reopening another filter shows its cache without a refetch, so drop the hidden ones:
      // they can still hold rows this clear deleted.
      queryClient.removeQueries({
        queryKey: ["notifications", "inbox"],
        type: "inactive",
      });
      queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
  });
}

export default useClearNotifications;
