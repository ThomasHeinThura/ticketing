import { createFileRoute } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  LoadingStatus,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { useTranslation } from "react-i18next";
import { AutomationRulesPanel } from "@/components/automation/automation-rules-panel";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/projects/$projectId/automations",
)({
  component: RouteComponent,
});

/**
 * Project automations: the Kaneo project settings page behind
 * `/agent/projects/{key}/settings/automations`. The API addresses a project's rules by its key.
 */
function RouteComponent() {
  const { t } = useTranslation("automations");
  const { projectId } = Route.useParams();
  const { workspace } = useWorkspacePermission();
  // Project authority is decided at this project (an inherited or project-only grant counts),
  // not by the workspace role alone.
  const { canManageProjectSettings, isCheckingPermissions } =
    useWorkspacePermission(workspace?.id, projectId);
  const { data: projects, isLoading } = useGetProjects({
    workspaceId: workspace?.id ?? "",
  });
  const project = projects?.find((candidate) => candidate.id === projectId);
  const pending = !workspace || isCheckingPermissions || isLoading;
  const placeholderVisible = useDelayedPending(pending);
  if (pending || (placeholderVisible && project))
    return (
      <LoadingStatus visible={placeholderVisible} label={t("list.loading")}>
        <div className="w-full max-w-[960px]">
          <Skeleton className="h-24 w-full" />
        </div>
      </LoadingStatus>
    );
  if (!project)
    return (
      <div className="w-full max-w-[960px]">
        <Alert variant="error">
          <AlertTitle>{t("project.notFoundTitle")}</AlertTitle>
          <AlertDescription>
            {t("project.notFoundDescription")}
          </AlertDescription>
        </Alert>
      </div>
    );
  return (
    <div className="w-full max-w-[960px]">
      <AutomationRulesPanel
        scope={{ kind: "project", projectKey: project.slug }}
        workspaceId={workspace.id}
        projectId={project.id}
        canManage={canManageProjectSettings()}
        title={t("project.title")}
        description={t("project.description")}
      />
    </div>
  );
}
