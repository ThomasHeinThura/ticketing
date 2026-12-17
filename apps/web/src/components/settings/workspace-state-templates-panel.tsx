import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
  Button,
  Input,
  LoadingStatus,
  SaveButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { Trash2 } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import PageTitle from "@/components/page-title";
import {
  createWorkspaceStateTemplate,
  deleteWorkspaceStateTemplate,
  getWorkspaceStateTemplates,
  patchWorkspaceStateTemplate,
  WorkspaceSettingsError,
  type WorkspaceStateTemplate,
} from "@/fetchers/project-settings-inheritance";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { HttpError } from "@/lib/http-error";
import { auditEntity } from "@/query-client/audit-invalidation";
import {
  isForbiddenError,
  SettingsAccessDenied,
  SettingsAccessError,
  SettingsAccessGate,
  useCapabilityCheckFailed,
  useSettingsAccess,
} from "./settings-access";

const GROUPS: WorkspaceStateTemplate["group"][] = [
  "backlog",
  "unstarted",
  "started",
  "completed",
  "cancelled",
];

const STATE_TEMPLATE_KEY_RE = /^[a-z0-9][a-z0-9_-]*$/u;
const BUILTIN_STATE_TEMPLATE_KEYS = new Set([
  "backlog",
  "to-do",
  "in-progress",
  "done",
  "cancelled",
]);

export function normalizeStateTemplateKey(raw: string): string {
  return raw
    .trim()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
}

type TemplateDraft = Pick<WorkspaceStateTemplate, "name" | "group">;

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

export function WorkspaceStateTemplatesPanel({
  workspaceId,
  showHeading = true,
}: {
  workspaceId: string;
  showHeading?: boolean;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const patchTemplate = useMutation({
    mutationFn: (v: {
      workspaceId: string;
      id: string;
      body: Parameters<typeof patchWorkspaceStateTemplate>[2];
    }) => patchWorkspaceStateTemplate(v.workspaceId, v.id, v.body),
    meta: {
      audits: {
        targets: (v: { workspaceId: string; id: string }) =>
          auditEntity("state_template", v.id, {
            kind: "workspace",
            workspaceId: v.workspaceId,
          }),
      },
    },
  });
  const addTemplate = useMutation({
    mutationFn: (v: {
      workspaceId: string;
      body: Parameters<typeof createWorkspaceStateTemplate>[1];
    }) => createWorkspaceStateTemplate(v.workspaceId, v.body),
    meta: {
      audits: {
        targets: (v: { workspaceId: string }, created: { id: string }) =>
          auditEntity("state_template", created.id, {
            kind: "workspace",
            workspaceId: v.workspaceId,
          }),
      },
    },
  });
  const deleteTemplate = useMutation({
    mutationFn: (v: {
      workspaceId: string;
      id: string;
      expectedVersion: number;
    }) => deleteWorkspaceStateTemplate(v.workspaceId, v.id, v.expectedVersion),
    meta: {
      audits: {
        targets: (v: { workspaceId: string; id: string }) =>
          auditEntity("state_template", v.id, {
            kind: "workspace",
            workspaceId: v.workspaceId,
          }),
      },
    },
  });
  const { canManageWorkspaceSettings, isCheckingPermissions } =
    useWorkspacePermission(workspaceId);
  // Without this the panel stays on its skeleton forever when `/api/capabilities` fails.
  const capabilityCheckFailed = useCapabilityCheckFailed(
    isCheckingPermissions ? workspaceId : undefined,
  );
  const canEdit = canManageWorkspaceSettings();
  const queryKey = ["workspace", workspaceId, "state-templates"] as const;
  // `GET .../state-templates` needs `workspace:manage_settings`: ask only once that is known.
  const canRead = canEdit === true && !isCheckingPermissions;
  const templatesQuery = useQuery({
    queryKey,
    queryFn: () => getWorkspaceStateTemplates(workspaceId),
    enabled: Boolean(workspaceId && canRead),
  });
  const [drafts, setDrafts] = useState<Record<string, TemplateDraft>>({});
  const [hydratedVersion, setHydratedVersion] = useState<string | null>(null);
  const [newKey, setNewKey] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);
  const [newName, setNewName] = useState("");
  const [newGroup, setNewGroup] =
    useState<WorkspaceStateTemplate["group"]>("backlog");
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [created, setCreated] = useState(false);
  const [creating, setCreating] = useState(false);
  const [deletingTemplate, setDeletingTemplate] =
    useState<WorkspaceStateTemplate | null>(null);
  const [failure, setFailure] = useState<
    | "stale"
    | "forbidden"
    | "invalidKey"
    | "keyTaken"
    | "lastEnabled"
    | "inUseByWorkflow"
    | "cannotDeleteBuiltin"
    | "workflowRequired"
    | "scheduledTransition"
    | "generic"
    | null
  >(null);
  const [impact, setImpact] = useState<{
    items: WorkspaceSettingsError["affectedItems"];
    hasHidden: boolean;
    source: "disable" | "delete";
  } | null>(null);

  useEffect(() => {
    if (!workspaceId) return;
    setNewKey("");
    setKeyTouched(false);
    setNewName("");
    setNewGroup("backlog");
    setCreated(false);
    setDeletingTemplate(null);
    setFailure(null);
    setImpact(null);
  }, [workspaceId]);
  useEffect(() => {
    const value = templatesQuery.data;
    if (!value || `${workspaceId}:${value.version}` === hydratedVersion) return;
    setDrafts(
      Object.fromEntries(
        value.templates.map((item) => [
          item.id,
          { name: item.name, group: item.group },
        ]),
      ),
    );
    setHydratedVersion(`${workspaceId}:${value.version}`);
  }, [templatesQuery.data, hydratedVersion, workspaceId]);
  useEffect(() => {
    if (
      templatesQuery.error instanceof HttpError &&
      templatesQuery.error.status === 403
    ) {
      void queryClient.invalidateQueries({
        queryKey: ["workspace-capabilities", workspaceId],
      });
    }
  }, [templatesQuery.error, queryClient, workspaceId]);

  const refreshCapabilities = () =>
    queryClient.invalidateQueries({
      queryKey: ["workspace-capabilities", workspaceId],
    });
  const handleError = (
    error: unknown,
    source: "create" | "save" | "toggle" | "delete" = "create",
  ) => {
    if (
      error instanceof WorkspaceSettingsError &&
      error.status === 409 &&
      error.code === "state_in_use"
    ) {
      setFailure(null);
      setImpact({
        items: error.affectedItems,
        hasHidden: error.hasHiddenAffectedItems,
        source: source === "delete" ? "delete" : "disable",
      });
      void templatesQuery.refetch();
      return;
    }
    if (error instanceof WorkspaceSettingsError && error.status === 409) {
      const code = error.code ?? error.message;
      setFailure(
        code === "state_template_key_taken"
          ? "keyTaken"
          : code === "workspace_requires_enabled_state"
            ? "lastEnabled"
            : code === "state_template_in_use_by_workflow"
              ? "inUseByWorkflow"
              : code === "builtin_state_template_cannot_be_deleted"
                ? "cannotDeleteBuiltin"
                : code === "workspace_state_workflow_required"
                  ? "workflowRequired"
                  : code === "workspace_state_scheduled_transition"
                    ? "scheduledTransition"
                    : "stale",
      );
      if (
        code !== "state_template_key_taken" &&
        code !== "workspace_requires_enabled_state" &&
        code !== "state_template_in_use_by_workflow" &&
        code !== "builtin_state_template_cannot_be_deleted"
      ) {
        void templatesQuery.refetch();
      }
    } else if (
      error instanceof WorkspaceSettingsError &&
      error.status === 403
    ) {
      setFailure("forbidden");
      void refreshCapabilities();
    } else if (
      error instanceof WorkspaceSettingsError &&
      error.status === 400 &&
      source === "create"
    ) {
      setFailure("invalidKey");
    } else {
      setFailure("generic");
      if (error instanceof WorkspaceSettingsError && error.status === 404) {
        void templatesQuery.refetch();
      }
    }
  };
  const replaceData = async (
    value: Awaited<ReturnType<typeof getWorkspaceStateTemplates>>,
  ) => {
    queryClient.setQueryData(queryKey, value);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["projects"] }),
      queryClient.invalidateQueries({
        queryKey: ["workspace", workspaceId, "project-settings"],
      }),
      queryClient.invalidateQueries({
        queryKey: ["work-item-types"],
      }),
      queryClient.invalidateQueries({
        queryKey: ["work-items", "transitions"],
      }),
    ]);
    setHydratedVersion(`${workspaceId}:${value.version}`);
    setDrafts(
      Object.fromEntries(
        value.templates.map((item) => [
          item.id,
          { name: item.name, group: item.group },
        ]),
      ),
    );
    setImpact(null);
    setFailure(null);
  };
  const saveTemplate = async (item: WorkspaceStateTemplate) => {
    const current = templatesQuery.data;
    const draft = drafts[item.id];
    if (!current || !draft || !canEdit || savingId || creating) return;
    const trimmedName = draft.name.trim();
    if (trimmedName.length === 0 || trimmedName.length > 200) {
      setFailure("generic");
      return;
    }
    const changed = trimmedName !== item.name || draft.group !== item.group;
    if (!changed) return;
    setSavingId(item.id);
    setSavingTemplate(true);
    setSavedId(null);
    setFailure(null);
    try {
      await patchTemplate.mutateAsync({
        workspaceId,
        id: item.id,
        body: {
          expectedVersion: current.version,
          ...(trimmedName !== item.name ? { name: trimmedName } : {}),
          ...(draft.group !== item.group ? { group: draft.group } : {}),
        },
      });
      const refreshed = await templatesQuery.refetch();
      if (refreshed.data) await replaceData(refreshed.data);
      setSavedId(item.id);
    } catch (error) {
      handleError(error, "save");
    } finally {
      setSavingId(null);
      setSavingTemplate(false);
    }
  };
  const toggleEnabled = async (item: WorkspaceStateTemplate) => {
    const current = templatesQuery.data;
    if (!current || !canEdit || savingId || creating) return;
    setSavingId(item.id);
    setFailure(null);
    setImpact(null);
    try {
      await patchTemplate.mutateAsync({
        workspaceId,
        id: item.id,
        body: { expectedVersion: current.version, enabled: !item.enabled },
      });
      const refreshed = await templatesQuery.refetch();
      if (refreshed.data) await replaceData(refreshed.data);
    } catch (error) {
      handleError(error, "toggle");
    } finally {
      setSavingId(null);
    }
  };
  const confirmDelete = async () => {
    const current = templatesQuery.data;
    const item = deletingTemplate;
    if (!current || !item || !canEdit || savingId || creating) return;
    setSavingId(item.id);
    setFailure(null);
    setImpact(null);
    try {
      await deleteTemplate.mutateAsync({
        workspaceId,
        id: item.id,
        expectedVersion: current.version,
      });
      await queryClient.invalidateQueries({ queryKey: ["workflows"] });
      const refreshed = await templatesQuery.refetch();
      if (refreshed.data) await replaceData(refreshed.data);
      setDeletingTemplate(null);
    } catch (error) {
      setDeletingTemplate(null);
      handleError(error, "delete");
    } finally {
      setSavingId(null);
    }
  };
  const createTemplate = async () => {
    const current = templatesQuery.data;
    if (!current || !canEdit || creating || savingId) return;
    const normalizedKey = normalizeStateTemplateKey(newKey);
    const trimmedName = newName.trim();
    if (
      normalizedKey.length > 80 ||
      !STATE_TEMPLATE_KEY_RE.test(normalizedKey)
    ) {
      setCreated(false);
      setFailure("invalidKey");
      return;
    }
    if (trimmedName.length === 0 || trimmedName.length > 200) {
      setCreated(false);
      setFailure("generic");
      return;
    }
    setNewKey(normalizedKey);
    setCreating(true);
    setCreated(false);
    setFailure(null);
    try {
      await addTemplate.mutateAsync({
        workspaceId,
        body: {
          expectedVersion: current.version,
          key: normalizedKey,
          name: trimmedName,
          group: newGroup,
        },
      });
      const refreshed = await templatesQuery.refetch();
      if (refreshed.data) await replaceData(refreshed.data);
      setNewKey("");
      setKeyTouched(false);
      setNewName("");
      setNewGroup("backlog");
      setCreated(true);
    } catch (error) {
      handleError(error, "create");
    } finally {
      setCreating(false);
    }
  };

  const pending = isCheckingPermissions || templatesQuery.isLoading;
  const placeholderVisible = useDelayedPending(pending, {
    releaseNow:
      !pending &&
      templatesQuery.isSuccess &&
      templatesQuery.data.templates.length === 0,
  });
  if (!isCheckingPermissions && !canEdit) {
    return <SettingsAccessDenied />;
  }

  if (isCheckingPermissions && capabilityCheckFailed) {
    return <SettingsAccessError />;
  }

  if (!templatesQuery.isError && (pending || (placeholderVisible && canEdit))) {
    return (
      <LoadingStatus
        visible={placeholderVisible}
        label={t("common:empty.loading")}
      >
        <section
          className="space-y-3"
          aria-busy="true"
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          data-testid="workspace-state-templates-loading"
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </section>
      </LoadingStatus>
    );
  }

  if (isForbiddenError(templatesQuery.error)) {
    return <SettingsAccessDenied />;
  }

  if (templatesQuery.isError || !templatesQuery.data) {
    return (
      <section
        className="space-y-3"
        aria-labelledby="workspace-state-templates-title"
      >
        {showHeading && (
          <h2
            id="workspace-state-templates-title"
            className="text-md font-medium"
          >
            {t("settings:workspaceStateTemplates.title")}
          </h2>
        )}
        <Alert variant="error" role="alert">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            {templatesQuery.error instanceof HttpError &&
            templatesQuery.error.status === 403
              ? t("settings:workspaceStateTemplates.forbidden")
              : t("settings:workspaceStateTemplates.loadError")}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void templatesQuery.refetch()}
            >
              {t("settings:workspaceStateTemplates.retry")}
            </Button>
          </AlertDescription>
        </Alert>
      </section>
    );
  }

  const stateTemplates = templatesQuery.data.templates;
  return (
    <section
      className="space-y-4"
      aria-labelledby="workspace-state-templates-title"
      data-testid="workspace-state-templates"
    >
      {showHeading && (
        <div className="space-y-1">
          <h2
            id="workspace-state-templates-title"
            className="text-md font-medium"
          >
            {t("settings:workspaceStateTemplates.title")}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t("settings:workspaceStateTemplates.description")}
          </p>
        </div>
      )}
      <div className="space-y-2">
        {stateTemplates.map((item) => {
          const draft = drafts[item.id] ?? {
            name: item.name,
            group: item.group,
          };
          const dirty = draft.name !== item.name || draft.group !== item.group;
          return (
            <div key={item.id} className="space-y-1">
              <div
                className="grid gap-3 rounded-md border border-border bg-sidebar p-3 sm:grid-cols-[minmax(8rem,1fr)_minmax(8rem,1fr)_minmax(8rem,1fr)_auto_auto] sm:items-center"
                data-testid={`state-template-${item.id}`}
              >
                <div className="min-w-0">
                  <p className="truncate text-xs text-muted-foreground">
                    {item.key}
                  </p>
                  <Input
                    aria-label={`${t("settings:workspaceStateTemplates.name")}: ${item.name}`}
                    value={draft.name}
                    disabled={
                      !canEdit ||
                      !item.enabled ||
                      savingId === item.id ||
                      creating
                    }
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        [item.id]: { ...draft, name: event.target.value },
                      }))
                    }
                  />
                </div>
                <Select
                  items={GROUPS.map((group) => ({
                    value: group,
                    label: t(
                      `settings:workspaceStateTemplates.groups.${group}`,
                    ),
                  }))}
                  value={draft.group}
                  disabled={
                    !canEdit ||
                    !item.enabled ||
                    savingId === item.id ||
                    creating
                  }
                  onValueChange={(value) => {
                    if (
                      GROUPS.includes(value as WorkspaceStateTemplate["group"])
                    )
                      setDrafts((current) => ({
                        ...current,
                        [item.id]: {
                          ...draft,
                          group: value as WorkspaceStateTemplate["group"],
                        },
                      }));
                  }}
                >
                  <SelectTrigger
                    aria-label={`${t("settings:workspaceStateTemplates.group")}: ${item.name}`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {GROUPS.map((group) => (
                      <SelectItem key={group} value={group}>
                        {t(`settings:workspaceStateTemplates.groups.${group}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {canEdit && (
                  <SaveButton
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={
                      (!dirty && !(savingTemplate && savingId === item.id)) ||
                      isCheckingPermissions ||
                      creating ||
                      (savingId !== null &&
                        !(savingTemplate && savingId === item.id))
                    }
                    pending={savingTemplate && savingId === item.id}
                    success={savedId === item.id}
                    savedLabel={t("common:actions.saved")}
                    workingLabel={t("common:actions.saving")}
                    onClick={() => void saveTemplate(item)}
                  >
                    {t("settings:workspaceStateTemplates.save")}
                  </SaveButton>
                )}
                <span className="text-xs text-muted-foreground">
                  {item.enabled
                    ? t("settings:workspaceStateTemplates.enabled")
                    : t("settings:workspaceStateTemplates.disabled")}
                </span>
                {canEdit &&
                  (BUILTIN_STATE_TEMPLATE_KEYS.has(item.key) ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={
                        dirty ||
                        savingId !== null ||
                        creating ||
                        isCheckingPermissions
                      }
                      onClick={() => void toggleEnabled(item)}
                    >
                      {item.enabled
                        ? t("settings:workspaceStateTemplates.disable")
                        : t("settings:workspaceStateTemplates.enable")}
                    </Button>
                  ) : (
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={
                          dirty ||
                          savingId !== null ||
                          creating ||
                          isCheckingPermissions
                        }
                        onClick={() => void toggleEnabled(item)}
                      >
                        {item.enabled
                          ? t("settings:workspaceStateTemplates.disable")
                          : t("settings:workspaceStateTemplates.enable")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`${t("settings:workspaceStateTemplates.delete")}: ${item.name}`}
                        disabled={
                          dirty ||
                          savingId !== null ||
                          creating ||
                          isCheckingPermissions
                        }
                        onClick={() => setDeletingTemplate(item)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("settings:workspaceStateTemplates.delete")}
                      </Button>
                    </div>
                  ))}
              </div>
              <Suspense fallback={null}>
                <SettingsHistory
                  target={{
                    kind: "entity",
                    type: "state_template",
                    id: item.id,
                    scope: { kind: "workspace", workspaceId },
                  }}
                />
              </Suspense>
            </div>
          );
        })}
      </div>
      {canEdit && (
        <div className="space-y-2 rounded-md border border-border bg-sidebar p-3">
          <div className="grid gap-3 sm:grid-cols-[minmax(8rem,1fr)_minmax(8rem,1fr)_minmax(8rem,1fr)_auto] sm:items-end">
            <div className="space-y-1">
              <label
                className="text-xs font-medium"
                htmlFor="new-state-template-key"
              >
                {t("settings:workspaceStateTemplates.key")}
              </label>
              <Input
                id="new-state-template-key"
                placeholder="qa-review"
                aria-invalid={
                  failure === "invalidKey" || failure === "keyTaken"
                }
                aria-describedby="new-state-template-key-hint"
                value={newKey}
                disabled={creating}
                onChange={(event) => {
                  setKeyTouched(true);
                  if (failure === "invalidKey" || failure === "keyTaken") {
                    setFailure(null);
                  }
                  setNewKey(event.target.value);
                }}
              />
            </div>
            <div className="space-y-1">
              <label
                className="text-xs font-medium"
                htmlFor="new-state-template-name"
              >
                {t("settings:workspaceStateTemplates.name")}
              </label>
              <Input
                id="new-state-template-name"
                value={newName}
                disabled={creating}
                onChange={(event) => {
                  const nextName = event.target.value;
                  setNewName(nextName);
                  if (!keyTouched) {
                    setNewKey(normalizeStateTemplateKey(nextName));
                  }
                }}
              />
            </div>
            <div className="space-y-1">
              <label
                className="text-xs font-medium"
                htmlFor="new-state-template-group"
              >
                {t("settings:workspaceStateTemplates.group")}
              </label>
              <Select
                items={GROUPS.map((group) => ({
                  value: group,
                  label: t(`settings:workspaceStateTemplates.groups.${group}`),
                }))}
                value={newGroup}
                disabled={creating}
                onValueChange={(value) => {
                  if (GROUPS.includes(value as WorkspaceStateTemplate["group"]))
                    setNewGroup(value as WorkspaceStateTemplate["group"]);
                }}
              >
                <SelectTrigger id="new-state-template-group">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {GROUPS.map((group) => (
                    <SelectItem key={group} value={group}>
                      {t(`settings:workspaceStateTemplates.groups.${group}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <SaveButton
              type="button"
              size="sm"
              disabled={
                (!newKey.trim() && !creating) ||
                (!newName.trim() && !creating) ||
                isCheckingPermissions
              }
              pending={creating}
              success={created}
              savedLabel={t("common:actions.saved")}
              workingLabel={t("common:actions.saving")}
              onClick={() => void createTemplate()}
            >
              {t("settings:workspaceStateTemplates.create")}
            </SaveButton>
          </div>
          <p
            id="new-state-template-key-hint"
            className="text-xs text-muted-foreground"
          >
            {t("settings:workspaceStateTemplates.keyHint")}
          </p>
        </div>
      )}
      {failure && (
        <Alert variant="error" role="alert">
          <AlertDescription>
            {t(`settings:workspaceStateTemplates.${failure}`)}
          </AlertDescription>
        </Alert>
      )}
      {impact && (
        <Alert
          variant="error"
          role="alert"
          data-testid="state-template-disable-impact"
        >
          <AlertDescription className="space-y-2">
            <p>
              {t(
                impact.source === "delete"
                  ? "settings:workspaceStateTemplates.deleteImpact"
                  : "settings:workspaceStateTemplates.disableImpact",
              )}
            </p>
            {impact.items.length > 0 && (
              <ul className="list-disc pl-5">
                {impact.items.map((item) => (
                  <li key={item.id}>
                    {item.projectName}: {item.key} — {item.title}
                  </li>
                ))}
              </ul>
            )}
            {impact.hasHidden && (
              <p>{t("settings:workspaceStateTemplates.hiddenAffectedItems")}</p>
            )}
          </AlertDescription>
        </Alert>
      )}
      <AlertDialog
        open={Boolean(deletingTemplate)}
        onOpenChange={(open) => {
          if (!open && !deleteTemplate.isPending) setDeletingTemplate(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings:workspaceStateTemplates.deleteTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings:workspaceStateTemplates.deleteDescription", {
                name: deletingTemplate?.name ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button variant="outline" disabled={deleteTemplate.isPending} />
              }
            >
              {t("common:actions.cancel")}
            </AlertDialogClose>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteTemplate.isPending}
              onClick={() => void confirmDelete()}
            >
              {deleteTemplate.isPending
                ? t("settings:workspaceStateTemplates.deleting")
                : t("settings:workspaceStateTemplates.deleteConfirm")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

export function WorkspaceStateTemplatesPage() {
  const { t } = useTranslation();
  const { data: workspace } = useActiveWorkspace();
  const access = useSettingsAccess((permission) =>
    permission.canManageWorkspaceSettings(),
  );
  const templates = useQuery({
    queryKey: ["workspace", workspace?.id ?? "", "state-templates"],
    queryFn: () => getWorkspaceStateTemplates(workspace?.id ?? ""),
    enabled: access === "allowed" && Boolean(workspace?.id),
  });
  if (access === "denied") return <NoAccessPage />;
  if (isForbiddenError(templates.error)) return <NoAccessPage />;
  return (
    <>
      <PageTitle title={t("settings:workspaceStateTemplates.title")} />
      <div className="mx-auto max-w-4xl space-y-6">
        <div className="space-y-2">
          <h1
            id="workspace-state-templates-title"
            className="text-xl/7 font-semibold"
          >
            {t("settings:workspaceStateTemplates.title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("settings:workspaceStateTemplates.description")}
          </p>
        </div>
        <SettingsAccessGate access={access}>
          {workspace?.id ? (
            <WorkspaceStateTemplatesPanel
              workspaceId={workspace.id}
              showHeading={false}
            />
          ) : null}
        </SettingsAccessGate>
      </div>
    </>
  );
}
