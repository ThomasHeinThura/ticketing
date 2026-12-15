import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@taskdesk/ui";
import { ChevronsUpDown, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import useGetProjects from "@/hooks/queries/project/use-get-projects";

type ProjectCrumbSelectProps = {
  workspaceId: string;
  projectId: string;
  projectName?: string;
  onSelectProject: (projectId: string) => void;
  onAddProject?: () => void;
};

export default function ProjectCrumbSelect({
  workspaceId,
  projectId,
  projectName,
  onSelectProject,
  onAddProject,
}: ProjectCrumbSelectProps) {
  const { t } = useTranslation();
  const { data: projects = [] } = useGetProjects({ workspaceId });

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={
          projectName
            ? `${t("navigation:projectViews.selectProject")}: ${projectName}`
            : t("navigation:projectViews.selectProject")
        }
        render={
          <Button
            variant="ghost"
            size="xs"
            className="h-7 justify-between gap-2.5 px-2 text-sm text-foreground"
          />
        }
      >
        <span className="truncate text-left">
          {projectName || t("navigation:projectViews.selectProject")}
        </span>
        <ChevronsUpDown className="size-3 text-foreground" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-72" align="start">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="text-[11px] uppercase tracking-wide">
            {t("navigation:sidebar.projects")}
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          {(projects ?? []).length > 0 ? (
            (projects ?? []).map((project) => {
              return (
                <DropdownMenuItem
                  key={project.id}
                  disabled={project.id === projectId}
                  onClick={() => onSelectProject(project.id)}
                  className="min-h-10 gap-2 text-sm"
                >
                  <span className="truncate">{project.name}</span>
                </DropdownMenuItem>
              );
            })
          ) : (
            <DropdownMenuItem
              disabled
              className="h-8 text-sm text-muted-foreground"
            >
              {t("navigation:projectViews.noProjects")}
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>
        {onAddProject ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem
                onClick={onAddProject}
                className="min-h-10 gap-2 text-sm"
              >
                <Plus className="size-4" />
                {t("navigation:projectList.addProject")}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
