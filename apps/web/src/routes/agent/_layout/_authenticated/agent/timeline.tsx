import { createFileRoute } from "@tanstack/react-router";
import { Skeleton } from "@taskdesk/ui";
import { lazy, Suspense } from "react";
import { parseTimelineScale } from "@/lib/project-board-search";

const WorkspaceTimeline = lazy(
  () => import("@/components/project/workspace-timeline"),
);

export const Route = createFileRoute("/_layout/_authenticated/agent/timeline")({
  validateSearch: (raw: Record<string, unknown>) => ({
    scale: parseTimelineScale(raw.scale) ?? ("weeks" as const),
  }),
  component: TimelineRoute,
});

function TimelineRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <Suspense
      fallback={
        <div className="space-y-3 p-4">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-20 w-full" />
        </div>
      }
    >
      <WorkspaceTimeline
        scale={search.scale}
        onScaleChange={(scale) =>
          void navigate({
            search: (previous: { scale: "weeks" | "months" }) => ({
              ...previous,
              scale,
            }),
            replace: true,
          })
        }
      />
    </Suspense>
  );
}
