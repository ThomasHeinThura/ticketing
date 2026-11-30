import { cn } from "@taskdesk/ui";
import { CircleCheck, CircleDashed } from "lucide-react";
import type { PortalProjectDetail } from "@/fetchers/portal/projects";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { formatPortalCalendarDate } from "./portal-project-format";

/**
 * The customer's timeline: the project's milestones in date order on one line, reached ones
 * filled. Pure CSS, no chart or Gantt code; only milestones the API returned (the customer-
 * visible ones) are drawn. It scrolls sideways instead of squeezing on a narrow screen.
 */
export function PortalMilestoneStrip({
  milestones,
}: {
  milestones: PortalProjectDetail["milestones"];
}) {
  const { t } = usePortalTranslation("portal");
  if (milestones.length === 0) return null;
  const ordered = [...milestones].sort((a, b) => a.date.localeCompare(b.date));
  return (
    <ol
      aria-label={t("projects.detail.milestones.timeline")}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must take focus so the keyboard can scroll it (axe scrollable-region-focusable)
      tabIndex={0}
      className="flex overflow-x-auto pb-2 focus-visible:outline-2 focus-visible:outline-ring"
    >
      {ordered.map((milestone, index) => {
        const reached = milestone.reachedAt !== null;
        const Icon = reached ? CircleCheck : CircleDashed;
        return (
          <li
            key={milestone.id}
            className="flex min-w-36 flex-1 flex-col gap-2"
          >
            <div className="flex items-center">
              <Icon
                aria-hidden="true"
                className={cn(
                  "size-5 shrink-0",
                  reached ? "text-success-foreground" : "text-muted-foreground",
                )}
              />
              {index < ordered.length - 1 ? (
                <span aria-hidden="true" className="h-0.5 flex-1 bg-border" />
              ) : null}
            </div>
            <div className="flex min-w-0 flex-col pe-4">
              <span className="break-words font-medium text-sm">
                {milestone.name}
              </span>
              <span className="text-muted-foreground text-xs">
                {formatPortalCalendarDate(milestone.date)}
                {" · "}
                {reached
                  ? t("projects.detail.milestones.reached")
                  : t("projects.detail.milestones.planned")}
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
