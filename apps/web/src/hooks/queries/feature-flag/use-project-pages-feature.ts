import { useQuery } from "@tanstack/react-query";
import { getResolvedFeatures } from "@/fetchers/agile";

function useResolvedFeatures(projectId: string | undefined) {
  return useQuery({
    queryKey: ["agile", "features", projectId],
    queryFn: () => getResolvedFeatures(projectId as string),
    enabled: Boolean(projectId),
    staleTime: 60_000,
  });
}

/**
 * Is `feature` on for this project (project, workspace, instance, default)? Shares the agile
 * switches' read, so one request serves every project tab. `undefined` while pending; off when
 * the read failed (fail closed).
 */
export function useProjectFeatureState(
  projectId: string | undefined,
  feature: string,
): boolean | undefined {
  const query = useResolvedFeatures(projectId);
  if (query.isError) return false;
  if (!query.data) return undefined;
  return query.data.some((entry) => entry.key === feature && entry.enabled);
}

export type ProjectFeatureResolution = "on" | "off" | "loading" | "error";

/**
 * Like `useProjectFeatureState`, but a failed read is `"error"`, never `"off"`: `"off"` means
 * the read succeeded and the switch is off. Use it to decide whether to skip a request; the
 * server still enforces the switch, so an unknown answer should not hide a working screen.
 */
export function useProjectFeatureResolution(
  projectId: string | undefined,
  feature: string,
): ProjectFeatureResolution {
  const query = useResolvedFeatures(projectId);
  if (query.isError) return "error";
  if (query.isPending || !query.data) return "loading";
  return query.data.some((entry) => entry.key === feature && entry.enabled)
    ? "on"
    : "off";
}

/** The same switch read, off while pending or failed (for showing or hiding a tab). */
export function useProjectFeature(
  projectId: string | undefined,
  feature: string,
): boolean {
  return useProjectFeatureState(projectId, feature) ?? false;
}

/** Is `feature.pages` on for this project? Off while pending or failed. */
export default function useProjectPagesFeature(projectId: string | undefined) {
  return useProjectFeature(projectId, "feature.pages");
}
