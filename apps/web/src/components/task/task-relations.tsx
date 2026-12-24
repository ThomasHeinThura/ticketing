import { useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Command,
  CommandCollection,
  CommandDialog,
  CommandDialogPopup,
  CommandEmpty,
  CommandFooter,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
  CommandPanel,
  CommandSeparator,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@taskdesk/ui";
import { Link2, RefreshCw, Search, X } from "lucide-react";
import { Fragment, memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/avatar";
import useCreateTaskRelation from "@/hooks/mutations/task-relation/use-create-task-relation";
import useDeleteTaskRelation from "@/hooks/mutations/task-relation/use-delete-task-relation";
import { useGetColumns } from "@/hooks/queries/column/use-get-columns";
import useGetProject from "@/hooks/queries/project/use-get-project";
import { useGetTasks } from "@/hooks/queries/task/use-get-tasks";
import useGetTaskRelations from "@/hooks/queries/task-relation/use-get-task-relations";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useGetActiveWorkspaceUsers } from "@/hooks/queries/workspace-users/use-get-active-workspace-users";
import { useOpenPendingAction } from "@/hooks/use-open-pending-action";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { getColumnIcon } from "@/lib/column";
import { getInitials } from "@/lib/get-initials";
import { toast } from "@/lib/toast";
import type Task from "@/types/task";
import RelationsSection from "./relations-section";
import SubtaskAssigneePopover from "./subtask-assignee-popover";
import SubtaskStatusPopover from "./subtask-status-popover";

type TaskRelationsProps = {
  taskId: string;
  projectId: string;
  workspaceId: string;
  /** The work item number; with the project slug it forms the key relation removal needs. */
  taskNumber?: number | null;
};

type TaskItem = {
  id: string;
  title: string;
  number: number | null;
  status: string;
};

type TaskGroup = {
  value: string;
  label: string;
  items: TaskItem[];
};

function TaskRelations({
  taskId,
  projectId,
  workspaceId,
  taskNumber,
}: TaskRelationsProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [isOpen, setIsOpen] = useState(true);
  const [commandOpen, setCommandOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedRelationType, setSelectedRelationType] = useState<
    "blocks" | "related"
  >("related");

  const {
    data: relations = [],
    isError,
    refetch,
  } = useGetTaskRelations(taskId);
  // The full project-task query is only needed while the relation picker is
  // open. Keeping it active on the detail page makes every task-field update
  // refresh and publish the entire project list, even though the closed panel
  // only needs column metadata and the embedded relation rows.
  const { data: projectData } = useGetTasks(projectId, commandOpen);
  const { data: columns = [] } = useGetColumns(projectId);
  const { data: project } = useGetProject({ id: projectId, workspaceId });
  const { data: workspace } = useActiveWorkspace();
  const { data: workspaceUsers } = useGetActiveWorkspaceUsers(
    workspace?.id ?? "",
  );
  const createRelation = useCreateTaskRelation();
  const deleteRelation = useDeleteTaskRelation();
  const openPendingAction = useOpenPendingAction();
  const { canUpdateTasks } = useWorkspacePermission();
  const canEdit = canUpdateTasks();

  useEffect(() => {
    if (!commandOpen) {
      setSearchQuery("");
    }
  }, [commandOpen]);

  const nonSubtaskRelations = relations.filter(
    (rel) => rel.relationType !== "subtask",
  );

  const groupedRelations = useMemo(() => {
    const groups: Record<
      string,
      Array<{
        id: string;
        relationType: string;
        task: NonNullable<(typeof nonSubtaskRelations)[number]["sourceTask"]>;
      }>
    > = {};

    for (const rel of nonSubtaskRelations) {
      const isSource = rel.sourceTaskId === taskId;
      const linkedTask = isSource ? rel.targetTask : rel.sourceTask;
      if (!linkedTask) continue;

      // "blocks" is directional: when the current task is the target it is the
      // one being blocked, so group it under a distinct "blocked_by" key.
      const type =
        rel.relationType === "blocks" && !isSource
          ? "blocked_by"
          : rel.relationType;
      if (!groups[type]) {
        groups[type] = [];
      }
      groups[type].push({
        id: rel.id,
        relationType: rel.relationType,
        task: linkedTask,
      });
    }

    return groups;
  }, [nonSubtaskRelations, taskId]);

  const existingRelatedTaskIds = new Set(
    nonSubtaskRelations.flatMap((rel) => [rel.sourceTaskId, rel.targetTaskId]),
  );
  existingRelatedTaskIds.add(taskId);

  const allTasks = useMemo(() => {
    if (!projectData) return [];
    const tasks: TaskItem[] = [];

    if ("columns" in projectData && Array.isArray(projectData.columns)) {
      for (const col of projectData.columns as Array<{
        tasks: TaskItem[];
      }>) {
        if (col.tasks) {
          for (const t of col.tasks) {
            tasks.push(t);
          }
        }
      }
    }

    return tasks;
  }, [projectData]);

  const finalStatusSlugs = useMemo(() => {
    return new Set(
      columns.filter((column) => column.isFinal).map((column) => column.id),
    );
  }, [columns]);

  const columnIconBySlug = useMemo(() => {
    return new Map(columns.map((column) => [column.id, column.icon]));
  }, [columns]);

  const filteredTasks = allTasks.filter(
    (t) => !existingRelatedTaskIds.has(t.id),
  );

  const commandGroups = useMemo<TaskGroup[]>(() => {
    return [
      {
        value: "tasks",
        label: t("tasksExtra:relations.tasksInProject"),
        items: filteredTasks,
      },
    ];
  }, [filteredTasks, t]);

  const handleLinkTask = async (targetTaskId: string) => {
    try {
      await createRelation.mutateAsync({
        sourceTaskId: taskId,
        targetTaskId,
        relationType: selectedRelationType,
      });
      setCommandOpen(false);
      setSearchQuery("");
    } catch {
      toast.error(t("tasksExtra:relations.linkError"));
    }
  };

  const handleRemoveRelation = async (relationId: string) => {
    if (!project?.slug || taskNumber == null) {
      toast.error(t("common:pendingDeletion.requestFailed"));
      return;
    }
    try {
      // Removal is only requested; the relation stays until the requester approves it.
      const pendingAction = await deleteRelation.mutateAsync({
        key: `${project.slug}-${taskNumber}`,
        id: relationId,
      });
      await openPendingAction(pendingAction);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("common:pendingDeletion.requestFailed"),
      );
    }
  };

  const handleNavigateToTask = (linkedTaskId: string) => {
    navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/task/$taskId",
      params: { workspaceId, projectId, taskId: linkedTaskId },
    });
  };

  const getAssignee = (userId: string | null) => {
    if (!userId || !workspaceUsers?.members) return null;
    return workspaceUsers.members.find((member) => member.userId === userId);
  };

  const buildTaskObject = (item: {
    task: NonNullable<(typeof nonSubtaskRelations)[number]["sourceTask"]>;
  }): Task => ({
    id: item.task.id,
    version: item.task.version,
    title: item.task.title,
    number: item.task.number,
    description: null,
    status: item.task.status,
    priority: item.task.priority,
    startDate: null,
    dueDate: null,
    position: null,
    createdAt: "",
    updatedAt: "",
    userId: item.task.userId,
    assigneeId: item.task.userId,
    assigneeName: item.task.assigneeName,
    assigneeImage: "",
    projectId: item.task.projectId,
  });

  const totalCount = nonSubtaskRelations.length;

  return (
    <>
      <RelationsSection
        open={isOpen}
        onOpenChange={setIsOpen}
        count={totalCount}
        title={t("tasksExtra:relations.title")}
        canEdit={canEdit}
        addLabel={t("tasksExtra:relations.selectTask")}
        onAdd={() => setCommandOpen(true)}
      >
        {Object.entries(groupedRelations).map(([type, items]) => (
          <div key={type} className="mt-1.5">
            <span className="text-[11px] text-muted-foreground px-2">
              {t(`tasksExtra:relations.types.${type}`, {
                defaultValue: type.replace(/_/g, " "),
              })}
            </span>
            <div className="flex flex-col mt-0.5">
              {items.map((item) => {
                const assignee = getAssignee(item.task.userId);
                const taskObj = buildTaskObject(item);

                return (
                  <ContextMenu key={item.id}>
                    <ContextMenuTrigger asChild>
                      <div className="group flex items-center gap-2 py-1 px-2 rounded-md hover:bg-accent/50 transition-colors cursor-default">
                        <SubtaskStatusPopover
                          tasks={[taskObj]}
                          projectId={projectId}
                        >
                          <Button
                            variant="ghost"
                            type="button"
                            className="shrink-0 flex items-center justify-center rounded p-0.5 transition-colors outline-none [&_svg]:text-muted-foreground hover:[&_svg]:text-foreground"
                          >
                            {getColumnIcon(
                              item.task.status,
                              finalStatusSlugs.has(item.task.status),
                              columnIconBySlug.get(item.task.status),
                            )}
                          </Button>
                        </SubtaskStatusPopover>

                        <Button
                          variant="ghost"
                          type="button"
                          className="flex-1 min-w-0 text-left outline-none"
                          onClick={() => handleNavigateToTask(item.task.id)}
                        >
                          <span
                            className={`text-sm truncate block ${finalStatusSlugs.has(item.task.status) ? "line-through text-muted-foreground" : "text-foreground"}`}
                          >
                            {item.task.title}
                          </span>
                        </Button>

                        <SubtaskAssigneePopover
                          tasks={[taskObj]}
                          workspaceId={workspaceId}
                        >
                          <Button
                            variant="ghost"
                            type="button"
                            className="shrink-0 flex items-center justify-center rounded p-0.5 transition-colors outline-none"
                          >
                            {item.task.userId && assignee ? (
                              <Avatar className="h-5 w-5">
                                <AvatarImage
                                  src={assignee?.user?.image ?? ""}
                                  alt={assignee?.user?.name || ""}
                                />
                                <AvatarFallback className="text-[9px] font-medium border border-border/30">
                                  {getInitials(assignee?.user?.name)}
                                </AvatarFallback>
                              </Avatar>
                            ) : (
                              <div
                                className="flex h-5 w-5 items-center justify-center rounded-full border border-dashed border-border/70"
                                title={t(
                                  "tasksExtra:popover.assignee.unassigned",
                                )}
                              >
                                <span className="text-[9px] font-medium text-muted-foreground">
                                  ?
                                </span>
                              </div>
                            )}
                          </Button>
                        </SubtaskAssigneePopover>
                      </div>
                    </ContextMenuTrigger>

                    <ContextMenuContent className="w-40">
                      <ContextMenuItem
                        onClick={() => handleNavigateToTask(item.task.id)}
                      >
                        <span>{t("tasksExtra:relations.openTask")}</span>
                      </ContextMenuItem>
                      {canEdit && (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuItem
                            className="text-destructive"
                            onClick={() => void handleRemoveRelation(item.id)}
                          >
                            <span>
                              {t("tasksExtra:relations.removeRelation")}
                            </span>
                          </ContextMenuItem>
                        </>
                      )}
                    </ContextMenuContent>
                  </ContextMenu>
                );
              })}
            </div>
          </div>
        ))}

        {isError ? (
          <Alert variant="error" className="mx-2">
            <AlertTitle>{t("common:error.title")}</AlertTitle>
            <AlertDescription>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void refetch()}
              >
                <RefreshCw aria-hidden="true" />
                {t("common:actions.tryAgain")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : totalCount === 0 ? (
          <p className="text-xs text-muted-foreground px-2 py-1">
            {t("tasksExtra:relations.empty")}
          </p>
        ) : null}
      </RelationsSection>

      <CommandDialog open={commandOpen} onOpenChange={setCommandOpen}>
        <CommandDialogPopup>
          <Command items={commandGroups}>
            <CommandInput
              placeholder={t("tasksExtra:relations.searchPlaceholder")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <CommandPanel>
              <CommandEmpty>
                <div className="text-center py-6">
                  <Search className="h-8 w-8 mx-auto mb-2 text-muted-foreground" />
                  <p className="text-sm text-muted-foreground">
                    {t("tasksExtra:relations.noTasksFound")}
                  </p>
                </div>
              </CommandEmpty>
              <CommandList>
                {(group: TaskGroup, groupIndex: number) => (
                  <Fragment key={group.value}>
                    <CommandGroup items={group.items}>
                      <CommandGroupLabel>{group.label}</CommandGroupLabel>
                      <CommandCollection>
                        {(item: TaskItem) => (
                          <CommandItem
                            key={item.id}
                            value={`${project?.slug}-${item.number} ${item.title}`}
                            onClick={() => handleLinkTask(item.id)}
                            className="flex items-center gap-3 py-2"
                          >
                            {getColumnIcon(
                              item.status,
                              false,
                              columnIconBySlug.get(item.status),
                            )}
                            <span className="text-xs text-muted-foreground shrink-0 font-mono">
                              {project?.slug}-{item.number}
                            </span>
                            <span className="text-sm truncate flex-1">
                              {item.title}
                            </span>
                          </CommandItem>
                        )}
                      </CommandCollection>
                    </CommandGroup>
                    {groupIndex < commandGroups.length - 1 && (
                      <CommandSeparator />
                    )}
                  </Fragment>
                )}
              </CommandList>
            </CommandPanel>
            <CommandFooter>
              <div className="flex items-center gap-3">
                <Button
                  variant="ghost"
                  type="button"
                  className={`flex items-center gap-1.5 text-xs px-2 py-1 rounded-md transition-colors ${selectedRelationType === "related" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                  onClick={() => setSelectedRelationType("related")}
                >
                  <Link2 className="size-3" />
                  {t("tasksExtra:relations.related")}
                </Button>
                <Button
                  variant="ghost"
                  type="button"
                  className={`flex items-center gap-1.5 text-xs px-2 py-1 rounded-md transition-colors ${selectedRelationType === "blocks" ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                  onClick={() => setSelectedRelationType("blocks")}
                >
                  <X className="size-3" />
                  {t("tasksExtra:relations.blocks")}
                </Button>
              </div>
              <span className="text-muted-foreground">
                {t("tasksExtra:relations.selectTask")}
              </span>
            </CommandFooter>
          </Command>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

export default memo(TaskRelations);
