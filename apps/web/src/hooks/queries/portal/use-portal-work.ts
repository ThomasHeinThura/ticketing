import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import {
  getPortalWorkBoard,
  getPortalWorkList,
  portalWorkKeys,
} from "@/fetchers/portal/work";

/**
 * The project's work as a list, a page at a time. Project Details reads the first page to decide
 * whether the Work tab shows, and the tab reads the same cached pages, so one request serves
 * both. Like the case lists, it refetches on mount so a returning customer sees current work.
 */
export function usePortalWorkList(
  portalUserId: string,
  projectKey: string,
  enabled = true,
) {
  return useInfiniteQuery({
    queryKey: portalWorkKeys.work(portalUserId, projectKey, "list"),
    queryFn: ({ pageParam }) => getPortalWorkList(projectKey, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled,
    refetchOnMount: "always",
  });
}

/** The board's first cards for every customer status; a column pages itself afterwards. */
export function usePortalWorkBoard(portalUserId: string, projectKey: string) {
  return useQuery({
    queryKey: portalWorkKeys.work(portalUserId, projectKey, "board"),
    queryFn: () => getPortalWorkBoard(projectKey),
    refetchOnMount: "always",
  });
}
