import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  type Query,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  LoadingStatus,
  motionDurationMs,
  motionEasing,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { GripVertical, Plus, Trash2 } from "lucide-react";
import { type CSSProperties, useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { EntityHistoryButton } from "@/components/settings/entity-history-button";
import { projectOverviewKeys } from "@/fetchers/project/overview";
import {
  getProjectSettingsInheritance,
  inheritProjectStateSet,
  WorkspaceSettingsError,
} from "@/fetchers/project-settings-inheritance";
import useArchiveProjectState from "@/hooks/mutations/project/use-archive-project-state";
import useCreateProjectState from "@/hooks/mutations/project/use-create-project-state";
import useUpdateProjectState from "@/hooks/mutations/project/use-update-project-state";
import useGetProjectStateTemplates from "@/hooks/queries/project/use-get-project-state-templates";
import useGetProjectStates from "@/hooks/queries/project/use-get-project-states";
import { useDndAccessibility } from "@/hooks/use-dnd-accessibility";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { HttpError } from "@/lib/http-error";
import { routes } from "@/lib/routes";
import { toast } from "@/lib/toast";
import { auditEntity } from "@/query-client/audit-invalidation";
import StateWipLimitField from "./state-wip-limit-field";

const NONE = "none";

type StateFailure =
  | "forbidden"
  | "noTransition"
  | "exists"
  | "inUse"
  | "isDefault"
  | "lastActive"
  | "scheduledTransition"
  | "workflowRequired"
  | "generic";

function classifyStateFailure(
  status: number | undefined,
  message: string | undefined,
): StateFailure {
  if (status === 403) return "forbidden";
  if (status === 409) {
    if (message?.includes("project_state_in_use")) return "inUse";
    if (message?.includes("project_state_is_default")) return "isDefault";
    if (message?.includes("project_state_last_active")) return "lastActive";
    if (message?.includes("project_state_scheduled_transition"))
      return "scheduledTransition";
    if (message?.includes("project_state_workflow_required"))
      return "workflowRequired";
    return "exists";
  }
  if (status === 422 && message?.includes("PR-17")) return "noTransition";
  return "generic";
}

const isCombinedBoardQuery = (query: { queryKey: readonly unknown[] }) =>
  query.queryKey[0] === "work-items" && query.queryKey[2] === "combined";

type ActiveQueryWatcher = {
  tracked: Set<Query>;
  unsubscribe: () => void;
};

// One tracked set and one QueryCache subscription per QueryClient. refresh() adds
// its matching active queries to the shared set instead of opening a listener on
// every call, so repeated refreshes against a query that never settles healthy
// still leave a single listener. The subscription closes itself once nothing is
// tracked and the WeakMap lets the whole entry die with its client.
const activeQueryWatchers = new WeakMap<QueryClient, ActiveQueryWatcher>();

function trackActiveQueries(queryClient: QueryClient, queries: Query[]) {
  if (queries.length === 0) return;
  let watcher = activeQueryWatchers.get(queryClient);
  if (!watcher) {
    const tracked = new Set<Query>();
    const entry: ActiveQueryWatcher = { tracked, unsubscribe: () => {} };
    entry.unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (
        event.type !== "removed" &&
        event.type !== "updated" &&
        event.type !== "observerRemoved"
      )
        return;
      const query = event.query;
      if (!tracked.has(query)) return;
      const { status, fetchStatus, isInvalidated } = query.state;
      if (
        event.type === "removed" ||
        (status === "success" && !isInvalidated && fetchStatus === "idle")
      ) {
        tracked.delete(query);
      } else if (
        query.getObserversCount() === 0 &&
        fetchStatus === "idle" &&
        (status === "error" || isInvalidated)
      ) {
        tracked.delete(query);
        queryClient.removeQueries({ queryKey: query.queryKey, exact: true });
      }
      if (tracked.size === 0) {
        entry.unsubscribe();
        if (activeQueryWatchers.get(queryClient) === entry) {
          activeQueryWatchers.delete(queryClient);
        }
      }
    });
    watcher = entry;
    activeQueryWatchers.set(queryClient, entry);
  }
  for (const query of queries) watcher.tracked.add(query);
}

/** One state row. The grip is the drag handle: it is the keyboard and touch activator too. */
function SortableStateRow({
  id,
  canEdit,
  handleLabel,
  children,
}: {
  id: string;
  canEdit: boolean;
  handleLabel: string;
  children: React.ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id,
    disabled: !canEdit,
    // The reorder already moves the row; animating the index change too replays it.
    animateLayoutChanges: () => false,
    transition: {
      duration: motionDurationMs("base"),
      easing: motionEasing("out"),
    },
  });
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
  };
  return (
    <li
      ref={setNodeRef}
      style={style}
      data-state-id={id}
      className={`flex flex-wrap items-center gap-2 p-2 border border-border rounded-md bg-sidebar hover:bg-sidebar-accent/50 transition-colors ${isDragging ? "opacity-60" : ""}`}
    >
      <Button
        ref={setActivatorNodeRef}
        type="button"
        variant="ghost"
        size="icon-sm"
        className="size-6 shrink-0 cursor-grab touch-none text-muted-foreground"
        aria-label={handleLabel}
        disabled={!canEdit}
        {...attributes}
        {...listeners}
      >
        <GripVertical className="w-4 h-4" />
      </Button>
      {children}
    </li>
  );
}

/**
 * Project settings -> States (PR-17): the project's own concrete states, each mapped to a
 * workspace state template. Reorder with dnd-kit sortable, as the board and list do (mouse,
 * touch and keyboard), make one the default for new work items, and add a state from a template that has an
 * outbound workflow transition (WF-2), or remove a non-default unused state (ADR 0011).
 * Needs the strict `project:manage_settings`; the server decides and a 403 is handled.
 */
export default function ProjectStatesEditor({
  projectId,
  workspaceId,
}: {
  projectId: string;
  workspaceId: string;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const inheritStateSet = useMutation({
    mutationFn: ({
      workspaceId: _workspaceId,
      ...input
    }: Parameters<typeof inheritProjectStateSet>[0] & {
      workspaceId: string;
    }) => inheritProjectStateSet(input),
    meta: {
      audits: {
        targets: (v: { workspaceId: string; projectId: string }) =>
          auditEntity("project", v.projectId, {
            kind: "project",
            workspaceId: v.workspaceId,
            projectId: v.projectId,
          }),
      },
    },
  });
  const { canManageProjectSettings, canManageWorkspaceSettings } =
    useWorkspacePermission(workspaceId, projectId);
  const canEdit = canManageProjectSettings();
  const canManageTemplates = canManageWorkspaceSettings();
  const {
    data: states,
    isLoading,
    isError,
    refetch,
  } = useGetProjectStates(projectId);
  const { data: templates } = useGetProjectStateTemplates(projectId, canEdit);
  const inheritanceKey = [
    "projects",
    projectId,
    "settings-inheritance",
  ] as const;
  const inheritance = useQuery({
    queryKey: inheritanceKey,
    queryFn: () => getProjectSettingsInheritance(projectId),
    enabled: Boolean(projectId),
  });
  const { mutateAsync: createState, isPending: isCreating } =
    useCreateProjectState();
  const { mutateAsync: updateState } = useUpdateProjectState();
  const { mutateAsync: archiveState, isPending: isArchiving } =
    useArchiveProjectState();

  // The local drag order is only valid for the server list it was made from: a refetch
  // (`states` is a new array) discards it, so it can never outlive a server change.
  const [draftOrder, setDraftOrder] = useState<{
    ids: string[];
    base: unknown;
  } | null>(null);
  const [templateId, setTemplateId] = useState<string>(NONE);
  const editorRef = useRef<HTMLDivElement>(null);
  const [toRemove, setToRemove] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [removeFailure, setRemoveFailure] = useState<StateFailure | null>(null);
  const [failure, setFailure] = useState<StateFailure | null>(null);
  const [inheritanceFailure, setInheritanceFailure] = useState<
    | "forbidden"
    | "stale"
    | "workflowRequired"
    | "scheduledTransition"
    | "generic"
    | null
  >(null);
  const [syncingInheritance, setSyncingInheritance] = useState(false);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 250, tolerance: 10 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  const describeState = useCallback(
    (id: string | number) => states?.find((state) => state.id === id)?.name,
    [states],
  );
  const dndAccessibility = useDndAccessibility(describeState);

  const refresh = async () => {
    // Inactive queries are evicted before the first await so they never start the
    // background refetches a refetchType "all" would trigger: one that begins paused
    // offline and fails after reconnect leaves old data under an error status, and
    // refetchOnMount is off app-wide, so a remount would sit on the cached error or
    // on stale board columns and fire no request.
    queryClient.removeQueries({
      queryKey: ["projects", projectId, "states"],
      type: "inactive",
    });
    queryClient.removeQueries({
      queryKey: ["work-items", "transitions"],
      type: "inactive",
    });
    queryClient.removeQueries({
      predicate: isCombinedBoardQuery,
      type: "inactive",
    });
    // Active queries can hit the same race after this point: a refetch paused
    // offline or still running when its screen unmounts settles unwatched, and a
    // late failure leaves the same erroring or stale cache. Track the matching
    // queries until they settle healthy; any left unwatched in error or still
    // invalidated are evicted so a remount fetches fresh.
    const queryCache = queryClient.getQueryCache();
    trackActiveQueries(queryClient, [
      ...queryCache.findAll({
        queryKey: ["projects", projectId, "states"],
        type: "active",
      }),
      ...queryCache.findAll({
        queryKey: ["work-items", "transitions"],
        type: "active",
      }),
      ...queryCache.findAll({
        predicate: isCombinedBoardQuery,
        type: "active",
      }),
    ]);
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ["projects", projectId, "states"],
      }),
      queryClient.invalidateQueries({
        queryKey: ["projects", projectId, "state-templates"],
      }),
      queryClient.invalidateQueries({
        queryKey: inheritanceKey,
      }),
      queryClient.invalidateQueries({
        queryKey: projectOverviewKeys.overview(projectId),
      }),
      queryClient.invalidateQueries({
        queryKey: ["work-items", "transitions"],
      }),
      queryClient.invalidateQueries({
        queryKey: ["work-item-types"],
      }),
      queryClient.invalidateQueries({
        predicate: isCombinedBoardQuery,
      }),
    ]);
  };

  const reportFailure = (error: unknown) => {
    const next =
      error instanceof HttpError
        ? classifyStateFailure(error.status, error.message)
        : "generic";
    setFailure(next);
    if (next === "forbidden") {
      void queryClient.invalidateQueries({
        queryKey: ["workspace-capabilities", workspaceId],
      });
    }
  };

  const placeholderVisible = useDelayedPending(isLoading, {
    releaseNow: !isLoading && (states?.length === 0 || inheritance.isError),
  });
  if (!isError && (isLoading || (placeholderVisible && states))) {
    return (
      <LoadingStatus
        visible={placeholderVisible}
        label={t("common:empty.loading")}
      >
        <div
          aria-busy="true"
          className="space-y-2"
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          data-testid="project-states-loading"
        >
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      </LoadingStatus>
    );
  }

  if (isError || !states) {
    return (
      <Alert variant="error" role="alert">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          {t("settings:projectStates.loadError")}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
          >
            {t("settings:projectGeneral.engagement.retry")}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }

  const order = draftOrder?.base === states ? draftOrder.ids : null;
  const setOrder = (ids: string[] | null) =>
    setDraftOrder(ids ? { ids, base: states } : null);
  const byId = new Map(states.map((state) => [state.id, state]));
  const shown = (order ?? states.map((state) => state.id))
    .map((id) => byId.get(id))
    .filter((state): state is (typeof states)[number] => state !== undefined);

  const addable = (templates ?? []).filter((template) => !template.inUse);
  const templateItems = [
    { value: NONE, label: t("settings:projectStates.pickTemplate") },
    ...addable.map((template) => ({
      value: template.id,
      label: template.hasOutboundTransition
        ? template.name
        : t("settings:projectStates.templateNoTransition", {
            name: template.name,
          }),
    })),
  ];

  const handleDragEnd = async (event: DragEndEvent) => {
    const { active, over } = event;
    if (!canEdit || !over || active.id === over.id) return;
    const ids = shown.map((state) => state.id);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from === -1 || to === -1) return;
    setOrder(arrayMove(ids, from, to));
    setFailure(null);
    try {
      await updateState({
        workspaceId,
        projectId,
        stateId: String(active.id),
        position: to,
      });
      await refresh();
    } catch (error) {
      setOrder(null);
      reportFailure(error);
    }
  };

  const handleDefault = async (stateId: string) => {
    setFailure(null);
    try {
      await updateState({ workspaceId, projectId, stateId, isDefault: true });
      await refresh();
      toast.success(t("settings:projectStates.defaultSaved"));
    } catch (error) {
      reportFailure(error);
    }
  };

  const handleCreate = async () => {
    if (templateId === NONE) return;
    setFailure(null);
    try {
      await createState({
        workspaceId,
        projectId,
        stateTemplateId: templateId,
      });
      setTemplateId(NONE);
      await refresh();
      toast.success(t("settings:projectStates.created"));
    } catch (error) {
      reportFailure(error);
    }
  };

  const handleRemove = async () => {
    if (!toRemove || !canEdit || isArchiving) return;
    const target = toRemove;
    setFailure(null);
    setRemoveFailure(null);
    try {
      const remainingStates = await archiveState({
        workspaceId,
        projectId,
        stateId: target.id,
      });
      queryClient.setQueryData(
        ["projects", projectId, "states"],
        remainingStates,
      );
      setToRemove(null);
      setRemoveFailure(null);
      await refresh();
      toast.success(t("settings:projectStates.removed"));
    } catch (error) {
      const next =
        error instanceof HttpError
          ? classifyStateFailure(error.status, error.message)
          : "generic";
      setRemoveFailure(next);
      if (next === "forbidden") {
        void queryClient.invalidateQueries({
          queryKey: ["workspace-capabilities", workspaceId],
        });
      }
    }
  };

  const handleInheritStateSet = async () => {
    const current = inheritance.data;
    if (!current || !canEdit || syncingInheritance) return;
    setInheritanceFailure(null);
    setSyncingInheritance(true);
    try {
      const updated = await inheritStateSet.mutateAsync({
        workspaceId,
        projectId,
        expectedProjectVersion: current.projectVersion,
        expectedWorkspaceVersion: current.workspaceVersion,
      });
      queryClient.setQueryData(inheritanceKey, updated);
      await refresh();
    } catch (error) {
      setInheritanceFailure(
        error instanceof WorkspaceSettingsError && error.status === 409
          ? error.message.includes("project_state_workflow_required")
            ? "workflowRequired"
            : error.message.includes("project_state_scheduled_transition")
              ? "scheduledTransition"
              : "stale"
          : error instanceof WorkspaceSettingsError && error.status === 403
            ? "forbidden"
            : "generic",
      );
      if (error instanceof WorkspaceSettingsError && error.status === 403) {
        void queryClient.invalidateQueries({
          queryKey: ["workspace-capabilities", workspaceId],
        });
      }
      if (error instanceof WorkspaceSettingsError && error.status === 409) {
        void inheritance.refetch();
      }
    } finally {
      setSyncingInheritance(false);
    }
  };

  return (
    <div
      ref={editorRef}
      tabIndex={-1}
      className="space-y-3 outline-none"
      data-testid="project-states-editor"
    >
      {inheritance.data && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-sidebar p-3"
          data-testid="project-state-inheritance"
        >
          <div className="space-y-1">
            <p className="text-sm font-medium">
              {t("settings:projectInheritance.states")}
            </p>
            <p className="text-xs text-muted-foreground">
              {inheritance.data.states.mode === "inherit"
                ? t("settings:projectInheritance.projectSet", {
                    count: inheritance.data.states.activeTemplateIds.length,
                  })
                : t("settings:projectInheritance.workspaceSet", {
                    count: inheritance.data.states.workspaceTemplateIds.length,
                  })}
            </p>
          </div>
          {canEdit && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={syncingInheritance}
              onClick={() => void handleInheritStateSet()}
            >
              {syncingInheritance
                ? t("settings:projectInheritance.saving")
                : t("settings:projectInheritance.useWorkspace")}
            </Button>
          )}
          {inheritanceFailure && (
            <p role="alert" className="w-full text-xs text-destructive">
              {t(`settings:projectInheritance.${inheritanceFailure}`)}
            </p>
          )}
        </div>
      )}
      {inheritance.isError && (
        <Alert variant="error" role="alert">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            {t("settings:projectInheritance.loadError")}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void inheritance.refetch()}
            >
              {t("settings:projectInheritance.retry")}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      <DndContext
        accessibility={dndAccessibility}
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        onDragEnd={(event) => void handleDragEnd(event)}
      >
        <SortableContext
          items={shown.map((state) => state.id)}
          strategy={verticalListSortingStrategy}
        >
          <ul className="space-y-1">
            {shown.map((state) => (
              <SortableStateRow
                key={state.id}
                id={state.id}
                canEdit={canEdit}
                handleLabel={t("settings:projectStates.reorder", {
                  name: state.name,
                })}
              >
                <span className="min-w-0 basis-[calc(100%-2rem)] truncate text-sm sm:basis-auto sm:flex-1">
                  {state.name}
                </span>
                {canEdit ? (
                  <StateWipLimitField
                    projectId={projectId}
                    workspaceId={workspaceId}
                    stateId={state.id}
                    stateName={state.name}
                  />
                ) : null}
                <EntityHistoryButton
                  name={state.name}
                  target={{
                    kind: "entity",
                    type: "state",
                    id: state.id,
                    scope: { kind: "project", workspaceId, projectId },
                  }}
                />
                <Badge variant="outline">
                  {t(`settings:projectStates.groups.${state.group}`)}
                </Badge>
                {state.isDefault ? (
                  <Badge variant="secondary">
                    {t("settings:projectStates.default")}
                  </Badge>
                ) : (
                  canEdit && (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7"
                        onClick={() => void handleDefault(state.id)}
                      >
                        {t("settings:projectStates.makeDefault")}
                      </Button>
                      {shown.length > 1 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="size-7 text-muted-foreground hover:text-destructive"
                          aria-label={t("settings:projectStates.removeNamed", {
                            name: state.name,
                          })}
                          disabled={isArchiving}
                          onClick={() =>
                            setToRemove({ id: state.id, name: state.name })
                          }
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      )}
                    </>
                  )
                )}
              </SortableStateRow>
            ))}
          </ul>
        </SortableContext>
      </DndContext>

      {canEdit && (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Select
              items={templateItems}
              value={templateId}
              disabled={isCreating || addable.length === 0}
              onValueChange={(value) =>
                setTemplateId(typeof value === "string" ? value : NONE)
              }
            >
              <SelectTrigger
                className="h-8 flex-1"
                aria-label={t("settings:projectStates.pickTemplate")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {templateItems.map((item) => (
                  <SelectItem
                    key={item.value}
                    value={item.value}
                    disabled={
                      item.value !== NONE &&
                      addable.find((template) => template.id === item.value)
                        ?.hasOutboundTransition === false
                    }
                  >
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1"
              disabled={templateId === NONE || isCreating}
              onClick={() => void handleCreate()}
            >
              <Plus className="w-3.5 h-3.5" />
              {t("settings:projectStates.add")}
            </Button>
          </div>
          {canManageTemplates && (
            <div>
              <Button
                variant="link"
                size="sm"
                className="h-auto px-0 text-xs"
                render={<Link to={routes.workspaceStates.path} />}
              >
                {t("settings:projectStates.manageTemplates")}
              </Button>
            </div>
          )}
        </div>
      )}

      {failure && (
        <Alert variant="error" role="alert">
          <AlertDescription>
            {t(`settings:projectStates.failure.${failure}`)}
          </AlertDescription>
        </Alert>
      )}

      <AlertDialog
        open={toRemove !== null}
        onOpenChange={(open) => {
          if (!open && !isArchiving) {
            setToRemove(null);
            setRemoveFailure(null);
          }
        }}
      >
        <AlertDialogContent finalFocus={editorRef}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings:projectStates.removeDialogTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings:projectStates.removeDialogDescription", {
                name: toRemove?.name ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {removeFailure && (
            <Alert variant="error" role="alert">
              <AlertDescription>
                {t(`settings:projectStates.failure.${removeFailure}`)}
              </AlertDescription>
            </Alert>
          )}
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button variant="outline" size="sm" disabled={isArchiving} />
              }
            >
              {t("common:actions.cancel")}
            </AlertDialogClose>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={isArchiving}
              onClick={() => void handleRemove()}
            >
              <Trash2 className="mr-1.5 size-3.5" />
              {t("settings:projectStates.remove")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
