import { useQuery } from "@tanstack/react-query";
import resolveProjectKey from "@/fetchers/project/resolve-project-key";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";

/**
 * The canonical `/agent/projects/{key}` project, found in the active workspace's projects.
 * `enabled: false` reads nothing (for a caller that only sometimes has a project key).
 * A key missing from the default list is checked against the list that includes archived
 * projects (as settings/projects.tsx does), so an archived project opens read-only instead
 * of rendering Not Found. When no live or archived project has the key, `currentKey` is the
 * key a renamed project holds now (asked of the reach-gated resolver, only on that full
 * miss), so the route can redirect an old link.
 */
export default function useProjectByKey(projectKey: string, enabled = true) {
  const { data: workspace, isLoading: loadingWorkspace } = useActiveWorkspace();
  const { data: projects, isLoading: loadingProjects } = useGetProjects(
    { workspaceId: workspace?.id ?? "" },
    enabled,
  );
  const liveProject = projects?.find(
    (candidate) => candidate.slug === projectKey,
  );
  const missed =
    enabled && Boolean(workspace) && Boolean(projects) && !liveProject;
  const {
    data: listWithArchived,
    isLoading: loadingWithArchived,
    isSuccess: listWithArchivedLoaded,
  } = useGetProjects(
    { workspaceId: workspace?.id ?? "", includeArchived: true },
    missed,
  );
  const project =
    liveProject ??
    (missed
      ? listWithArchived?.find(
          (candidate) =>
            candidate.slug === projectKey && candidate.deletedAt === null,
        )
      : undefined);
  // The resolver runs only once both lists agree the key is missing: a renamed project that
  // is now archived still belongs to its new key, and a found project must never redirect.
  const unresolved = missed && listWithArchivedLoaded && !project;
  const { data: currentKey } = useQuery({
    queryKey: ["project-key", workspace?.id, projectKey],
    queryFn: () =>
      resolveProjectKey({ workspaceId: workspace?.id ?? "", key: projectKey }),
    enabled: unresolved && Boolean(projectKey),
    retry: false,
    // A cached answer whose target is no longer live is stale: ask again instead of redirecting on it.
    staleTime: (query) =>
      query.state.data &&
      !projects?.some((candidate) => candidate.slug === query.state.data) &&
      !listWithArchived?.some(
        (candidate) =>
          candidate.slug === query.state.data && candidate.deletedAt === null,
      )
        ? 0
        : 60_000,
  });
  // An archived rename target still opens read-only, so it counts as a live redirect target.
  const targetLive =
    projects?.some((candidate) => candidate.slug === currentKey) ||
    listWithArchived?.some(
      (candidate) =>
        candidate.slug === currentKey && candidate.deletedAt === null,
    );
  return {
    project,
    // Used only while the key misses and its target is live, so a rename chain never loops on stale answers.
    currentKey:
      unresolved && targetLive ? (currentKey ?? undefined) : undefined,
    workspaceId: project?.workspaceId ?? workspace?.id ?? "",
    isLoading:
      loadingWorkspace ||
      (enabled &&
        Boolean(workspace) &&
        (loadingProjects || (missed && loadingWithArchived))),
  };
}
