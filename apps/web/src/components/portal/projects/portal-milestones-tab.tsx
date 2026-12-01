import type { PortalProjectDetail } from "@/fetchers/portal/projects";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { PortalMilestoneStrip } from "./portal-milestone-strip";
import { MilestonesCard, Section } from "./portal-project-overview";

/** The Milestones tab: the timeline strip, then the dated list with each one's status. */
export function PortalMilestonesTab({
  project,
}: {
  project: PortalProjectDetail;
}) {
  const { t } = usePortalTranslation("portal");
  return (
    <>
      <Section title={t("projects.detail.milestones.timeline")}>
        <PortalMilestoneStrip milestones={project.milestones} />
      </Section>
      <MilestonesCard project={project} />
    </>
  );
}
