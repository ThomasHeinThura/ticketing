import { useQuery } from "@tanstack/react-query";
import { getScheduleProject } from "@/fetchers/work-item/get-schedule-project";
import { useNativeWorkItemRealtime } from "@/hooks/use-native-work-item-realtime";
import { HttpError } from "@/lib/http-error";
export function useScheduleProject(
  projectId: string,
  workspaceId: string,
  filter = "",
) {
  const accessLost = (error: unknown) =>
    error instanceof HttpError && [401, 403, 404].includes(error.status);
  // Realtime invalidates ["work-items", projectId]; the poll is only the fallback.
  const { status: realtimeStatus } = useNativeWorkItemRealtime(
    projectId ? [`project:${projectId}`] : [],
  );
  const query = useQuery({
    queryKey: ["work-items", projectId, "schedule", workspaceId, filter],
    queryFn: ({ signal }) =>
      getScheduleProject(projectId, workspaceId, signal, filter),
    enabled: Boolean(projectId && workspaceId),
    retry: (attempt, error) => !accessLost(error) && attempt < 2,
    refetchInterval: (query) => {
      const error = query.state.error;
      if (accessLost(error)) return false;
      // A failed read keeps the fallback poll even while realtime is connected.
      return error || realtimeStatus !== "available" ? 30000 : false;
    },
    refetchIntervalInBackground: false,
  });
  return { ...query, data: query.isError ? undefined : query.data };
}
