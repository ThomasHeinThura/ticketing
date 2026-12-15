import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useParams } from "@tanstack/react-router";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
  Skeleton,
} from "@taskdesk/ui";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { z } from "zod";
import { ActionTooltip } from "@/components/common/action-tooltip";
import { NoAccessPage } from "@/components/common/page-states";
import { ErrorDisplay } from "@/components/errors/error-display";
import PageTitle from "@/components/page-title";
import DefaultCommentVisibilitySetting from "@/components/project/default-comment-visibility-setting";
import ProjectEngagementSettings from "@/components/project/project-engagement-settings";
import ProjectNotFound from "@/components/project/project-not-found";
import {
  classifyPlanningFailure,
  projectKeyError,
} from "@/components/project/project-planning-form";
import ProjectPlanningSettings from "@/components/project/project-planning-settings";
import { TasksImportExport } from "@/components/project/tasks-import-export.tsx";
import {
  isForbiddenError,
  useCapabilityCheckFailed,
} from "@/components/settings/settings-access";
import { SettingsAccessPage } from "@/components/settings/settings-access-page";
import icons from "@/constants/project-icons";
import useArchiveProject from "@/hooks/mutations/project/use-archive-project";
import useDeleteProject from "@/hooks/mutations/project/use-delete-project";
import useUnarchiveProject from "@/hooks/mutations/project/use-unarchive-project";
import useUpdateProject from "@/hooks/mutations/project/use-update-project";
import useGetProject from "@/hooks/queries/project/use-get-project";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useOpenPendingAction } from "@/hooks/use-open-pending-action";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { cn } from "@/lib/cn";
import { HttpError } from "@/lib/http-error";
import { toast } from "@/lib/toast";

function ReadOnlyProjectIcon({ name }: { name: string }) {
  const Icon = icons[(name as keyof typeof icons) || "Layout"] || icons.Layout;
  return <Icon className="h-4 w-4" aria-hidden="true" />;
}

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/projects/$projectId/general",
)({
  component: RouteComponent,
});

type ProjectFormValues = {
  name: string;
  slug: string;
  description?: string;
  icon: string;
};

type NormalizedProjectValues = {
  name: string;
  slug: string;
  description: string;
  icon: string;
};

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

function normalizeProjectValues(
  data: ProjectFormValues,
): NormalizedProjectValues {
  return {
    name: data.name.trim(),
    slug: data.slug.trim(),
    description: (data.description ?? "").trim(),
    icon: data.icon || "Layout",
  };
}

function isNotFoundError(error: unknown) {
  if (error instanceof HttpError) return error.status === 404;
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { status?: unknown }).status === 404
  );
}

function RouteComponent() {
  const { projectId } = useParams({ strict: false });
  const { data: workspace } = useActiveWorkspace();
  return <ProjectGeneral key={`${workspace?.id ?? ""}:${projectId ?? ""}`} />;
}

function ProjectGeneral() {
  const { t } = useTranslation();
  const { projectId: rawProjectId } = useParams({ strict: false });
  const projectId = rawProjectId ?? "";
  const {
    data: workspace,
    isLoading: isWorkspaceLoading,
    isError: isWorkspaceError,
    error: workspaceError,
  } = useActiveWorkspace();
  // The project itself (`GET /project/:id`), not the legacy board payload: this page needs
  // only its metadata, so it never loads or polls the old column and task data.
  const {
    data: projectData,
    isLoading: isProjectLoading,
    isError: isProjectError,
    error: projectError,
    refetch: refetchProject,
  } = useGetProject({
    id: projectId,
    workspaceId: workspace?.id ?? "",
  });
  const project =
    projectData &&
    projectData.id === projectId &&
    workspace?.id &&
    projectData.workspaceId === workspace?.id
      ? projectData
      : undefined;
  // PR-13: a key is 2-15 uppercase letters. The project's own stored key stays valid while
  // unchanged (legacy keys predate the rule); the server applies the same exemption.
  const storedKey = project?.slug ?? null;
  const projectSchema = useMemo(
    () =>
      z.object({
        name: z
          .string()
          .trim()
          .min(1, t("settings:projectGeneral.validation.nameRequired")),
        slug: z.string().superRefine((value, ctx) => {
          const problem = projectKeyError(value, storedKey);
          if (problem === "required") {
            ctx.addIssue({
              code: "custom",
              message: t("settings:projectGeneral.validation.keyRequired"),
            });
          } else if (problem === "format") {
            ctx.addIssue({
              code: "custom",
              message: t("settings:projectGeneral.validation.keyFormat"),
            });
          }
        }),
        description: z.string().optional(),
        icon: z
          .string()
          .min(1, t("settings:projectGeneral.validation.iconRequired")),
      }),
    [t, storedKey],
  );

  const queryClient = useQueryClient();
  const openPendingAction = useOpenPendingAction();
  const activeRef = useRef(true);
  const debounceTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const isSavingRef = useRef(false);
  const writeTailRef = useRef<Promise<void>>(Promise.resolve());
  const queuedSaveRef = useRef<ProjectFormValues | null>(null);
  const lastSavedRef = useRef<NormalizedProjectValues | null>(null);
  const confirmedSlugRef = useRef<string | null>(null);
  const [iconPopoverOpen, setIconPopoverOpen] = useState(false);
  const [iconSearch, setIconSearch] = useState("");
  const [renameKeyOpen, setRenameKeyOpen] = useState(false);
  const [isRenamingKey, setIsRenamingKey] = useState(false);

  const { mutateAsync: updateProject } = useUpdateProject();
  const { mutateAsync: deleteProject, isPending: isDeleting } =
    useDeleteProject();
  const deleteProjectButtonRef = useRef<HTMLButtonElement>(null);
  const archiveProject = useArchiveProject();
  const unarchiveProject = useUnarchiveProject();
  const [archiveDialogOpen, setArchiveDialogOpen] = useState(false);
  const {
    canUpdateProjects,
    canDeleteProjects,
    canArchiveProjects,
    canExportTasks,
    isCheckingPermissions,
  } = useWorkspacePermission(workspace?.id, projectId || undefined);
  const capabilityCheckFailed = useCapabilityCheckFailed(
    isCheckingPermissions ? workspace?.id : undefined,
  );
  const isArchived = project?.archivedAt != null;
  const canEdit = Boolean(project) && !isArchived && canUpdateProjects();
  const canDelete = Boolean(project) && canDeleteProjects();
  // Archive/unarchive needs the strict project:archive grant (A8-2), not update or delete.
  const canArchive = Boolean(project) && canArchiveProjects();
  const canExport = Boolean(project) && canExportTasks();

  const projectForm = useForm<ProjectFormValues>({
    resolver: standardSchemaResolver(projectSchema),
    mode: "onChange",
    defaultValues: {
      name: project?.name || "",
      slug: project?.slug || "",
      description: project?.description || "",
      icon: project?.icon || "Layout",
    },
  });

  const { getValues, reset } = projectForm;
  useEffect(() => {
    if (!project) {
      lastSavedRef.current = null;
      return;
    }

    if (confirmedSlugRef.current === project.slug)
      confirmedSlugRef.current = null;
    const nextValues = {
      name: project.name || "",
      slug: confirmedSlugRef.current ?? project.slug ?? "",
      description: project.description || "",
      icon: project.icon || "Layout",
    };
    const current = normalizeProjectValues(getValues());
    const previous = lastSavedRef.current;
    if (
      !previous ||
      (current.name === previous.name &&
        current.slug === previous.slug &&
        current.description === previous.description &&
        current.icon === previous.icon)
    ) {
      reset(nextValues, {
        keepDirty: false,
        keepTouched: false,
        keepIsValid: true,
      });
    }
    lastSavedRef.current = normalizeProjectValues(nextValues);
  }, [project, getValues, reset]);

  const serializeWrite = useCallback(
    <T,>(write: () => Promise<T>): Promise<T> => {
      const result = writeTailRef.current.then(write);
      writeTailRef.current = result.then(
        () => {},
        () => {},
      );
      return result;
    },
    [],
  );

  // PR-14: renaming the key is allowed but discouraged (existing work items keep the old
  // prefix), so it is NEVER part of the debounced autosave or the navigate-away flush: it
  // goes through `confirmRenameKey` below after an explicit confirmation. Everything else
  // autosaves as before, always sending the key the project already has.
  const saveProject = useCallback(
    async (data: ProjectFormValues, flush = false) => {
      if ((!activeRef.current && !flush) || !project?.id) return;

      if (isSavingRef.current) {
        queuedSaveRef.current = data;
        return;
      }

      const normalizedData = normalizeProjectValues(data);

      isSavingRef.current = true;

      try {
        const saved = await serializeWrite(async () => {
          const baseline = lastSavedRef.current;
          const nameChanged = baseline?.name !== normalizedData.name;
          const descriptionChanged =
            baseline?.description !== normalizedData.description;
          const iconChanged = baseline?.icon !== normalizedData.icon;
          if (!nameChanged && !descriptionChanged && !iconChanged) return false;
          await updateProject({
            id: project.id,
            ...(nameChanged ? { name: normalizedData.name } : {}),
            ...(descriptionChanged
              ? { description: normalizedData.description }
              : {}),
            ...(iconChanged ? { icon: normalizedData.icon } : {}),
          });
          lastSavedRef.current = {
            ...normalizedData,
            slug: baseline?.slug ?? project.slug,
          };
          return true;
        });
        if (!saved) return;

        // Keep a newer draft, including an unconfirmed key, while this save completes.
        const current = normalizeProjectValues(projectForm.getValues());
        if (
          activeRef.current &&
          current.name === normalizedData.name &&
          current.slug === normalizedData.slug &&
          current.description === normalizedData.description &&
          current.icon === normalizedData.icon
        ) {
          projectForm.reset(normalizedData, { keepDirty: false });
        }

        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["projects"] }),
          queryClient.invalidateQueries({
            queryKey: ["projects", workspace?.id],
          }),
          queryClient.invalidateQueries({
            queryKey: ["projects", workspace?.id, project.id],
          }),
        ]);
        if (activeRef.current)
          toast.success(t("settings:projectGeneral.toastUpdated"));
      } catch (error) {
        if (!activeRef.current) return;
        toast.error(
          error instanceof Error
            ? error.message
            : t("settings:projectGeneral.toastUpdateError"),
        );
      } finally {
        isSavingRef.current = false;

        if (queuedSaveRef.current) {
          const queuedData = queuedSaveRef.current;
          queuedSaveRef.current = null;
          await saveProject(queuedData, true);
        }
      }
    },
    [
      project?.id,
      project?.slug,
      updateProject,
      serializeWrite,
      queryClient,
      workspace?.id,
      projectForm,
      t,
    ],
  );

  const pendingKey = (projectForm.watch("slug") ?? "").trim();
  // The persisted key: the last one this page saved, else the loaded project's.
  const persistedKey = lastSavedRef.current?.slug ?? project?.slug ?? "";
  const keyChanged = Boolean(persistedKey) && pendingKey !== persistedKey;
  const keyProblem = projectKeyError(pendingKey, persistedKey);

  const confirmRenameKey = useCallback(async () => {
    if (!project?.id) return;
    const next = normalizeProjectValues(
      projectForm.getValues() as ProjectFormValues,
    );
    if (projectKeyError(next.slug, persistedKey) !== null) return;
    if (queuedSaveRef.current) queuedSaveRef.current = next;
    setIsRenamingKey(true);
    try {
      await serializeWrite(async () => {
        await updateProject({
          id: project.id,
          slug: next.slug,
          ...(next.name !== lastSavedRef.current?.name
            ? { name: next.name }
            : {}),
          ...(next.description !== lastSavedRef.current?.description
            ? { description: next.description }
            : {}),
          ...(next.icon !== lastSavedRef.current?.icon
            ? { icon: next.icon }
            : {}),
        });
        lastSavedRef.current = next;
        confirmedSlugRef.current = next.slug;
      });
      if (!activeRef.current) return;
      const current = normalizeProjectValues(projectForm.getValues());
      if (
        current.name === next.name &&
        current.slug === next.slug &&
        current.description === next.description &&
        current.icon === next.icon
      )
        projectForm.reset(next, { keepDirty: false });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["tasks", project.id] }),
        queryClient.invalidateQueries({ queryKey: ["projects"] }),
        queryClient.invalidateQueries({
          queryKey: ["projects", workspace?.id],
        }),
        queryClient.invalidateQueries({
          queryKey: ["projects", workspace?.id, project.id],
        }),
      ]);
      setRenameKeyOpen(false);
      toast.success(t("settings:projectGeneral.keyRenamed"));
    } catch (error) {
      if (!activeRef.current) return;
      const failure =
        error instanceof HttpError
          ? classifyPlanningFailure(error.status, error.message)
          : "generic";
      setRenameKeyOpen(false);
      toast.error(
        failure === "keyTaken"
          ? t("settings:projectGeneral.keyTaken")
          : failure === "keyFormat"
            ? t("settings:projectGeneral.validation.keyFormat")
            : t("settings:projectGeneral.toastUpdateError"),
      );
    } finally {
      if (activeRef.current) setIsRenamingKey(false);
    }
  }, [
    project,
    persistedKey,
    projectForm,
    updateProject,
    serializeWrite,
    queryClient,
    workspace?.id,
    t,
  ]);

  const saveProjectRef = useRef(saveProject);
  const projectFormRef = useRef(projectForm);
  saveProjectRef.current = saveProject;
  projectFormRef.current = projectForm;

  const debouncedSave = useCallback(() => {
    if (debounceTimeoutRef.current) {
      clearTimeout(debounceTimeoutRef.current);
    }

    debounceTimeoutRef.current = setTimeout(async () => {
      // The key is confirmed separately (PR-14), so an unconfirmed or invalid key never
      // blocks the autosave of the other fields.
      const isValid = await projectForm.trigger([
        "name",
        "description",
        "icon",
      ]);
      if (isValid && activeRef.current) {
        // Always save latest values to avoid staleness while typing
        const latest = projectForm.getValues();
        saveProject(latest as ProjectFormValues);
      }
    }, 800);
  }, [projectForm, saveProject]);

  useEffect(() => {
    if (!canEdit) return;
    // Do not gate on formState.isDirty here: after setValue (e.g. icon pick), the
    // watch callback can run before RHF updates isDirty, so the debounced save never runs.
    const subscription = projectForm.watch(() => {
      debouncedSave();
    });

    return () => subscription.unsubscribe();
  }, [projectForm, debouncedSave, canEdit]);

  useLayoutEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      if (debounceTimeoutRef.current) {
        clearTimeout(debounceTimeoutRef.current);
        debounceTimeoutRef.current = null;
      }
      // Flush pending edits if the user navigates away before the debounce fires.
      void (async () => {
        const latest = projectFormRef.current.getValues() as ProjectFormValues;
        const normalized = normalizeProjectValues(latest);
        const last = lastSavedRef.current;
        if (!last) return;
        // The key is excluded on purpose: leaving the page must never rename it (PR-14).
        const hasPendingChanges =
          last.name !== normalized.name ||
          last.description !== normalized.description ||
          last.icon !== normalized.icon;
        if (!hasPendingChanges) return;

        const isValid = await projectFormRef.current.trigger([
          "name",
          "description",
          "icon",
        ]);
        if (isValid) {
          await saveProjectRef.current(latest, true);
        }
      })();
    };
  }, []);

  const handleDeleteProject = useCallback(async () => {
    if (!project?.id) return;
    const deleteTrigger = deleteProjectButtonRef.current;
    const finalFocus = () =>
      deleteTrigger?.isConnected ? deleteTrigger : false;

    try {
      // The in-place approval dialog is the single confirmation (PA-3). Deletion is only
      // requested: the project stays (and the user stays on it) until the requester approves.
      const pendingAction = await deleteProject({ id: project.id });
      await openPendingAction({ ...pendingAction, finalFocus });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("settings:projectGeneral.toastDeleteError"),
      );
    }
  }, [project?.id, deleteProject, openPendingAction, t]);

  const handleArchiveProject = useCallback(() => {
    if (!project?.id) return;
    archiveProject.mutate(
      { id: project.id },
      {
        onSuccess: () => {
          setArchiveDialogOpen(false);
          toast.success(t("settings:projectGeneral.toastArchiveSuccess"));
        },
        onError: (error) =>
          toast.error(
            error instanceof HttpError && error.status === 409
              ? t("settings:projectGeneral.archiveHasActiveChildren")
              : t("settings:projectGeneral.toastArchiveError"),
          ),
      },
    );
  }, [project?.id, archiveProject, t]);

  const handleUnarchiveProject = useCallback(() => {
    if (!project?.id) return;
    unarchiveProject.mutate(
      { id: project.id },
      {
        onSuccess: () =>
          toast.success(t("settings:projectGeneral.toastUnarchiveSuccess")),
        onError: (error) =>
          toast.error(
            error instanceof HttpError && error.status === 409
              ? t("settings:projectGeneral.unarchiveParentArchived")
              : t("settings:projectGeneral.toastUnarchiveError"),
          ),
      },
    );
  }, [project?.id, unarchiveProject, t]);

  if (
    isWorkspaceLoading ||
    (Boolean(workspace?.id) && isProjectLoading && Boolean(projectId))
  ) {
    return (
      <>
        <PageTitle title={t("settings:projectGeneral.pageTitle")} />
        <h1 className="sr-only">{t("settings:projectGeneral.title")}</h1>
        <div
          aria-label={t("common:empty.loading")}
          className="w-full max-w-[960px]"
          data-testid="project-general-loading"
          role="status"
        >
          <Skeleton className="h-32 w-full" />
        </div>
      </>
    );
  }

  if (isWorkspaceError) {
    return (
      <>
        <PageTitle title={t("settings:projectGeneral.pageTitle")} />
        <h1 className="sr-only">{t("settings:projectGeneral.title")}</h1>
        <div className="w-full max-w-[960px]">
          <ErrorDisplay
            error={workspaceError}
            onRetry={() =>
              void queryClient.invalidateQueries({ queryKey: ["workspaces"] })
            }
          />
        </div>
      </>
    );
  }

  if (isProjectError && isForbiddenError(projectError)) {
    return isCheckingPermissions ? (
      <SettingsAccessPage
        access={capabilityCheckFailed ? "error" : "checking"}
        titleKey="settings:projectGeneral.title"
        pageTitleKey="settings:projectGeneral.pageTitle"
        descriptionKey="settings:projectGeneral.subtitle"
      />
    ) : (
      <NoAccessPage />
    );
  }

  if (isProjectError && !isNotFoundError(projectError)) {
    return (
      <>
        <PageTitle title={t("settings:projectGeneral.pageTitle")} />
        <h1 className="sr-only">{t("settings:projectGeneral.title")}</h1>
        <div className="w-full max-w-[960px]">
          <ErrorDisplay
            error={projectError}
            onRetry={() => void refetchProject()}
          />
        </div>
      </>
    );
  }

  if (!project) {
    return (
      <>
        <PageTitle title={t("settings:projectGeneral.pageTitle")} />
        <h1 className="sr-only">{t("settings:projectGeneral.title")}</h1>
        <ProjectNotFound className="w-full max-w-[960px]" />
      </>
    );
  }

  return (
    <>
      <PageTitle title={t("settings:projectGeneral.pageTitle")} />
      <div className="w-full max-w-[960px] space-y-6">
        <div className="space-y-1.5">
          <h1 className="text-xl/7 font-semibold tracking-tight">
            {t("settings:projectGeneral.title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("settings:projectGeneral.subtitle")}
          </p>
        </div>

        <div className="space-y-6">
          <div className="space-y-1">
            <h2 className="text-base/6 font-semibold tracking-tight">
              {t("settings:projectGeneral.projectInfoTitle")}
            </h2>
            <p className="text-xs/4.5 text-muted-foreground">
              {t("settings:projectGeneral.projectInfoSubtitle")}
            </p>
          </div>

          {workspace?.id ? (
            <Suspense fallback={null}>
              <SettingsHistory
                target={{
                  kind: "entity",
                  type: "project",
                  id: project.id,
                  scope: {
                    kind: "project",
                    workspaceId: workspace.id,
                    projectId: project.id,
                  },
                }}
              />
            </Suspense>
          ) : null}
          <div className="space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-5">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div className="space-y-0.5">
                <p className="text-sm font-medium">
                  {t("settings:projectGeneral.iconLabel")}
                </p>
                <p className="text-xs text-muted-foreground">
                  {t("settings:projectGeneral.iconHint")}
                </p>
              </div>
              <div className="flex items-center gap-3">
                {canEdit ? (
                  <Popover
                    open={iconPopoverOpen}
                    onOpenChange={(open) => {
                      setIconPopoverOpen(open);
                      if (!open) setIconSearch("");
                    }}
                    modal={true}
                  >
                    <ActionTooltip
                      label={t("settings:projectGeneral.pickIconTitle")}
                    >
                      <PopoverTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-8 w-auto justify-start gap-2 font-normal"
                        >
                          {(() => {
                            const selectedKey =
                              (projectForm.watch(
                                "icon",
                              ) as keyof typeof icons) || "Layout";
                            const SelectedIcon =
                              icons[selectedKey] || icons.Layout;
                            return (
                              <SelectedIcon
                                className="h-4 w-4"
                                aria-hidden="true"
                              />
                            );
                          })()}
                          <span className="truncate text-xs">
                            {t("settings:projectGeneral.pickIconTitle")}
                          </span>
                        </Button>
                      </PopoverTrigger>
                    </ActionTooltip>
                    <PopoverContent className="w-80" align="end">
                      <div className="space-y-2">
                        <Input
                          value={iconSearch}
                          onChange={(e) => setIconSearch(e.target.value)}
                          aria-label={t(
                            "settings:projectGeneral.searchIconsPlaceholder",
                          )}
                          placeholder={t(
                            "settings:projectGeneral.searchIconsPlaceholder",
                          )}
                          className="h-8 text-xs"
                        />
                        <div className="max-h-[280px] overflow-y-auto pr-1">
                          <div className="grid grid-cols-6 gap-1.5">
                            {Object.entries(icons)
                              .filter(([iconName]) =>
                                iconName
                                  .toLowerCase()
                                  .includes(iconSearch.trim().toLowerCase()),
                              )
                              .map(([iconName, Icon]) => {
                                const isSelected =
                                  projectForm.getValues("icon") === iconName;
                                return (
                                  <ActionTooltip
                                    key={iconName}
                                    label={iconName}
                                  >
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      onClick={() => {
                                        projectForm.setValue("icon", iconName, {
                                          shouldDirty: true,
                                          shouldValidate: true,
                                        });
                                        setIconPopoverOpen(false);
                                        setIconSearch("");
                                      }}
                                      className={cn(
                                        "h-10 items-center justify-center rounded-md p-0",
                                        isSelected &&
                                          "bg-sidebar-accent text-sidebar-accent-foreground",
                                      )}
                                      aria-label={iconName}
                                    >
                                      <Icon className="h-4 w-4" />
                                    </Button>
                                  </ActionTooltip>
                                );
                              })}
                          </div>
                        </div>
                      </div>
                    </PopoverContent>
                  </Popover>
                ) : (
                  <ReadOnlyProjectIcon name={projectForm.watch("icon")} />
                )}
              </div>
            </div>

            <Separator />

            <Form {...projectForm}>
              <form className="space-y-4">
                <FormField
                  control={projectForm.control}
                  name="name"
                  render={({ field }) => (
                    <FormItem>
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                        <div className="space-y-0.5">
                          {canEdit ? (
                            <FormLabel className="text-sm font-medium">
                              {t("settings:projectGeneral.projectNameLabel")}
                            </FormLabel>
                          ) : (
                            <p className="text-sm font-medium">
                              {t("settings:projectGeneral.projectNameLabel")}
                            </p>
                          )}
                          <p className="text-xs text-muted-foreground">
                            {t("settings:projectGeneral.projectNameHint")}
                          </p>
                        </div>
                        {canEdit ? (
                          <FormControl>
                            <Input
                              className="w-full sm:w-64"
                              placeholder={t(
                                "settings:projectGeneral.projectNamePlaceholder",
                              )}
                              {...field}
                            />
                          </FormControl>
                        ) : (
                          <p>{field.value}</p>
                        )}
                      </div>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <Separator />

                <FormField
                  control={projectForm.control}
                  name="slug"
                  render={({ field }) => (
                    <FormItem>
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                        <div className="space-y-0.5">
                          {canEdit ? (
                            <FormLabel className="text-sm font-medium">
                              {t("settings:projectGeneral.keyLabel")}
                            </FormLabel>
                          ) : (
                            <p className="text-sm font-medium">
                              {t("settings:projectGeneral.keyLabel")}
                            </p>
                          )}
                          <p className="text-xs text-muted-foreground">
                            {t("settings:projectGeneral.keyHint", {
                              slug: projectForm.watch("slug") || "ABC",
                            })}
                          </p>
                        </div>
                        {canEdit ? (
                          <FormControl>
                            <Input
                              className="w-full sm:w-64"
                              placeholder={t(
                                "settings:projectGeneral.keyPlaceholder",
                              )}
                              {...field}
                            />
                          </FormControl>
                        ) : (
                          <p>{field.value}</p>
                        )}
                      </div>
                      <FormMessage />
                      {canEdit && keyChanged && keyProblem === null && (
                        <div
                          className="flex flex-wrap items-center justify-end gap-2"
                          data-testid="project-key-rename"
                        >
                          <p className="text-xs text-muted-foreground">
                            {t("settings:projectGeneral.keyRenamePending")}
                          </p>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => setRenameKeyOpen(true)}
                          >
                            {t("settings:projectGeneral.keyRenameAction")}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              projectForm.setValue(
                                "slug",
                                project?.slug ?? "",
                                {
                                  shouldValidate: true,
                                },
                              )
                            }
                          >
                            {t("settings:projectGeneral.keyRenameCancel")}
                          </Button>
                        </div>
                      )}
                    </FormItem>
                  )}
                />

                <Separator />

                <FormField
                  control={projectForm.control}
                  name="description"
                  render={({ field }) => (
                    <FormItem>
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                        <div className="space-y-0.5">
                          {canEdit ? (
                            <FormLabel className="text-sm font-medium">
                              {t("settings:projectGeneral.descriptionLabel")}
                            </FormLabel>
                          ) : (
                            <p className="text-sm font-medium">
                              {t("settings:projectGeneral.descriptionLabel")}
                            </p>
                          )}
                          <p className="text-xs text-muted-foreground">
                            {t("settings:projectGeneral.descriptionHint")}
                          </p>
                        </div>
                        {canEdit ? (
                          <FormControl>
                            <Input
                              className="w-full sm:w-64"
                              placeholder={t(
                                "settings:projectGeneral.descriptionPlaceholder",
                              )}
                              {...field}
                            />
                          </FormControl>
                        ) : (
                          <p>{field.value}</p>
                        )}
                      </div>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </form>
            </Form>
            {workspace?.id && project?.id && (
              <>
                <Separator />
                <ProjectEngagementSettings
                  projectId={project.id}
                  workspaceId={workspace.id}
                />
              </>
            )}
            {workspace?.id && project?.id && (
              <>
                <Separator />
                <ProjectPlanningSettings
                  projectId={project.id}
                  workspaceId={workspace.id}
                />
              </>
            )}
            {workspace?.id && project?.id && (
              <DefaultCommentVisibilitySetting
                projectId={project.id}
                workspaceId={workspace.id}
              />
            )}
            {project && canExport && (
              <>
                <Separator />
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium">
                      {t("settings:projectGeneral.exportWorkItems")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:projectGeneral.exportWorkItemsDescription")}
                    </p>
                  </div>
                  <TasksImportExport project={project} />
                </div>
              </>
            )}
          </div>
        </div>

        {(canDelete || canArchive) && (
          <div className="space-y-6">
            <div className="space-y-1">
              <h2 className="text-md font-medium">
                {t("settings:projectGeneral.dangerZone")}
              </h2>
              <p className="text-xs text-muted-foreground">
                {t("settings:projectGeneral.dangerZoneSubtitle")}
              </p>
            </div>

            <div className="space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-5">
              {canArchive && (
                <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium">
                      {isArchived
                        ? t("settings:projectGeneral.unarchiveProject")
                        : t("settings:projectGeneral.archiveProject")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {isArchived
                        ? t(
                            "settings:projectGeneral.unarchiveProjectDescription",
                          )
                        : t(
                            "settings:projectGeneral.archiveProjectDescription",
                          )}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    onClick={() =>
                      isArchived
                        ? handleUnarchiveProject()
                        : setArchiveDialogOpen(true)
                    }
                    disabled={
                      !project ||
                      archiveProject.isPending ||
                      unarchiveProject.isPending
                    }
                    data-testid="project-general-archive-toggle"
                  >
                    {isArchived
                      ? unarchiveProject.isPending
                        ? t("settings:projectGeneral.unarchiving")
                        : t("settings:projectGeneral.unarchiveProject")
                      : archiveProject.isPending
                        ? t("settings:projectGeneral.archiving")
                        : t("settings:projectGeneral.archiveProject")}
                  </Button>
                </div>
              )}
              {canDelete && (
                <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <div className="space-y-0.5">
                    <p className="text-sm font-medium">
                      {t("settings:projectGeneral.deleteProject")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:projectGeneral.deleteProjectDescription")}
                    </p>
                  </div>
                  <Button
                    ref={deleteProjectButtonRef}
                    variant="ghost"
                    size="sm"
                    className="text-destructive hover:text-destructive transition-colors"
                    type="button"
                    onClick={() => void handleDeleteProject()}
                    disabled={!project || isDeleting}
                  >
                    {isDeleting
                      ? t("common:actions.deleting")
                      : t("settings:projectGeneral.deleteProject")}
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
      <AlertDialog
        open={renameKeyOpen}
        onOpenChange={(open) => {
          if (!open && !isRenamingKey) setRenameKeyOpen(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings:projectGeneral.keyRenameTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings:projectGeneral.keyRenameDescription", {
                oldKey: persistedKey,
                newKey: pendingKey,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              variant="outline"
              disabled={isRenamingKey}
              onClick={() => setRenameKeyOpen(false)}
            >
              {t("common:actions.cancel")}
            </Button>
            <Button
              disabled={isRenamingKey}
              onClick={() => void confirmRenameKey()}
            >
              {t("settings:projectGeneral.keyRenameConfirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog
        open={archiveDialogOpen}
        onOpenChange={(open) => {
          if (!open && !archiveProject.isPending) setArchiveDialogOpen(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings:projectGeneral.archiveDialogTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings:projectGeneral.archiveDialogDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button
              variant="outline"
              disabled={archiveProject.isPending}
              onClick={() => setArchiveDialogOpen(false)}
            >
              {t("common:actions.cancel")}
            </Button>
            <Button
              disabled={archiveProject.isPending}
              onClick={handleArchiveProject}
              data-testid="project-general-archive-confirm"
            >
              {t("settings:projectGeneral.archiveConfirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
