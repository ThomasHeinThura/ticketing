import { useNavigate } from "@tanstack/react-router";
import {
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@taskdesk/ui";
import {
  ArrowDown,
  ArrowUp,
  Folder,
  Forward,
  Pin,
  PinOff,
  Settings,
  Trash2,
} from "lucide-react";
import {
  moveProjectByOffsetInPreference,
  type ProjectListPreferenceValue,
  pinProjectInPreference,
  unpinProjectInPreference,
} from "@/components/project-list/project-list-order";
import type getProjects from "@/fetchers/project/get-projects";
import useDeleteProject from "@/hooks/mutations/project/use-delete-project";
import { useOpenPendingAction } from "@/hooks/use-open-pending-action";
import { useAgentTranslation } from "@/lib/i18n/agent-translation";
import { routes } from "@/lib/routes";
import { toast } from "@/lib/toast";

type ProjectRecord = NonNullable<
  Awaited<ReturnType<typeof getProjects>>
>[number];

export default function NavProjectsItemMenu({
  project,
  projects,
  pinned,
  pinnedOnly,
  pinnedIds,
  canMoveUp,
  canMoveDown,
  canDeleteProject,
  isMobile,
  preferenceValue,
  visibleProjectIds,
  savePreference,
  onRestoreFocus,
  onAnnounce,
  onOpenProject,
}: {
  project: ProjectRecord;
  projects: readonly ProjectRecord[];
  pinned: boolean;
  pinnedOnly: boolean;
  pinnedIds: ReadonlySet<string>;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canDeleteProject: boolean;
  isMobile: boolean;
  preferenceValue: ProjectListPreferenceValue;
  visibleProjectIds: readonly string[];
  savePreference: (next: ProjectListPreferenceValue) => boolean;
  onRestoreFocus: (projectId: string) => void;
  onAnnounce: (message: string) => void;
  onOpenProject: (project: ProjectRecord) => void;
}) {
  const { t, i18n } = useAgentTranslation();
  const navigate = useNavigate();
  const openPendingAction = useOpenPendingAction();
  const { mutateAsync: deleteProject } = useDeleteProject();

  const togglePin = () => {
    const next = pinned
      ? unpinProjectInPreference(preferenceValue, project.id)
      : pinProjectInPreference(preferenceValue, project.id);
    if (savePreference(next) && pinned && pinnedOnly)
      onRestoreFocus(project.id);
  };

  const moveProjectByOffset = (offset: -1 | 1) => {
    const result = moveProjectByOffsetInPreference({
      projects,
      preference: preferenceValue,
      visibleProjectIds,
      projectId: project.id,
      offset,
      locale: i18n.language,
    });
    if (!result.changed) return;
    if (!savePreference(result.value)) return;
    const groupIds = visibleProjectIds.filter(
      (id) => pinnedIds.has(id) === (result.group === "pinned"),
    );
    const position = groupIds.indexOf(project.id) + offset + 1;
    if (position > 0) {
      onAnnounce(
        t("workspace:projects.movedToPosition", {
          name: project.name,
          position,
          total: groupIds.length,
        }),
      );
    }
  };

  // The in-place approval dialog is the single confirmation (PA-3): no pre-confirm.
  // Deletion is only requested; the project stays until the requester approves it.
  const requestProjectDeletion = async () => {
    try {
      const pendingAction = await deleteProject({ id: project.id });
      await openPendingAction(pendingAction);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("common:pendingDeletion.requestFailed"),
      );
    }
  };

  return (
    <DropdownMenuContent
      className="min-w-44 rounded-lg"
      side={isMobile ? "bottom" : "right"}
      align={isMobile ? "end" : "start"}
    >
      <DropdownMenuItem
        className="min-h-9 items-center cursor-pointer text-sm"
        onClick={() => onOpenProject(project)}
      >
        <Folder className="text-muted-foreground" />
        <span>{t("navigation:projectList.viewProject")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        className="min-h-9 items-center cursor-pointer text-sm"
        onClick={() => {
          navigator.clipboard.writeText(
            `${window.location.origin}${routes.projectOverview.build({ projectKey: project.slug })}`,
          );
          toast.success(t("navigation:projectList.linkCopied"));
        }}
      >
        <Forward className="text-muted-foreground" />
        <span>{t("navigation:projectList.shareProject")}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className="min-h-9 items-center cursor-pointer text-sm"
        onClick={togglePin}
      >
        {pinned ? (
          <PinOff className="text-muted-foreground" />
        ) : (
          <Pin className="text-muted-foreground" />
        )}
        <span>
          {pinned
            ? t("workspace:projects.unpin")
            : t("workspace:projects.pinToTop")}
        </span>
      </DropdownMenuItem>
      <DropdownMenuItem
        className="min-h-9 items-center cursor-pointer text-sm"
        disabled={!canMoveUp}
        onClick={() => moveProjectByOffset(-1)}
      >
        <ArrowUp className="text-muted-foreground" />
        <span>{t("workspace:projects.moveUp")}</span>
      </DropdownMenuItem>
      <DropdownMenuItem
        className="min-h-9 items-center cursor-pointer text-sm"
        disabled={!canMoveDown}
        onClick={() => moveProjectByOffset(1)}
      >
        <ArrowDown className="text-muted-foreground" />
        <span>{t("workspace:projects.moveDown")}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem
        className="min-h-9 items-center cursor-pointer text-sm"
        onClick={() => {
          navigate({
            to: routes.projectSettingsGeneral.path,
            params: { projectId: project.id },
          });
        }}
      >
        <Settings className="text-muted-foreground" />
        <span>{t("navigation:projectList.projectSettings")}</span>
      </DropdownMenuItem>
      {canDeleteProject ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="min-h-9 items-center text-destructive cursor-pointer text-sm"
            onClick={() => void requestProjectDeletion()}
          >
            <Trash2 className="text-destructive" />
            <span>{t("navigation:projectList.deleteProject")}</span>
          </DropdownMenuItem>
        </>
      ) : null}
    </DropdownMenuContent>
  );
}
