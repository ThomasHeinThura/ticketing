import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
  Label,
  LoadingStatus,
  SAVE_FEEDBACK_HOLD_MS,
  SaveButton,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useDelayedPending,
} from "@taskdesk/ui";

import { ChevronLeft, Plus, RefreshCw, Trash2 } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import PageTitle from "@/components/page-title";
import {
  isForbiddenError,
  useCapabilityCheckFailed,
} from "@/components/settings/settings-access";
import { SettingsAccessPage } from "@/components/settings/settings-access-page";
import { SETTINGS_WIDE_PAGE_CLASS } from "@/components/settings/settings-surface";
import { CabTemplatePanel } from "@/components/workflow/cab-template-panel";
import {
  type NamedOption,
  WorkflowAddTransitionDialog,
} from "@/components/workflow/workflow-add-transition-dialog";
import { WorkflowValidationDialog } from "@/components/workflow/workflow-validation-dialog";
import {
  createWorkflow,
  createWorkflowVersion,
  getWorkflow,
  getWorkflows,
  previewWorkflowPublication,
  publishWorkflowVersion,
  toTransitionInput,
  type WorkflowDetail,
  type WorkflowTransitionInput,
  type WorkflowValidation,
} from "@/fetchers/workflow";
import useGetProjectStateTemplates from "@/hooks/queries/project/use-get-project-state-templates";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import useWorkspaceRoles from "@/hooks/queries/workspace/use-workspace-roles";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { authClient } from "@/lib/auth-client";
import { HttpError } from "@/lib/http-error";
import { parseWorkflowSettingsSearch, routes } from "@/lib/routes";
import { toast } from "@/lib/toast";
import { auditEntity } from "@/query-client/audit-invalidation";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/workspace/workflows",
)({
  validateSearch: parseWorkflowSettingsSearch,
  component: WorkflowSettingsRoute,
});

/** The workflow a write touched, read from the result so a later navigation cannot change it. */
const workflowTarget = (
  _: unknown,
  r: { workflowId: string; workspaceId: string },
) =>
  auditEntity("workflow", r.workflowId, {
    kind: "workspace",
    workspaceId: r.workspaceId,
  });

function versionStatus(
  workflow: WorkflowDetail,
  version: WorkflowDetail["versions"][number],
): "active" | "draft" | "superseded" {
  if (version.id === workflow.activeVersionId) return "active";
  return version.publishedAt ? "superseded" : "draft";
}

const STATUS_VARIANT = {
  active: "success",
  draft: "warning",
  superseded: "secondary",
} as const;

function WorkflowSettingsRoute() {
  const navigate = useNavigate({ from: Route.fullPath });
  const { data: session } = authClient.useSession();
  const { workflowId } = Route.useSearch();
  const { data: workspace } = useActiveWorkspace();
  const { canManageWorkflows, isCheckingPermissions } =
    useWorkspacePermission();
  const capabilityCheckFailed = useCapabilityCheckFailed(
    isCheckingPermissions ? workspace?.id : undefined,
  );
  const projects = useGetProjects({
    workspaceId: !isCheckingPermissions ? (workspace?.id ?? "") : "",
  });
  // State templates are workspace-wide; any project can list them for their names.
  const templates = useGetProjectStateTemplates(
    !isCheckingPermissions ? projects.data?.[0]?.id : undefined,
  );
  const roles = useWorkspaceRoles(
    !isCheckingPermissions ? workspace?.id : undefined,
  );
  const canManage = canManageWorkflows() && !isCheckingPermissions;
  const states: NamedOption[] = (templates.data ?? []).map((template) => ({
    id: template.id,
    name: template.name,
  }));
  const projectOptions: NamedOption[] = (projects.data ?? []).map(
    (project) => ({ id: project.id, name: project.name }),
  );
  const roleOptions: NamedOption[] = (roles.data ?? []).map((role) => ({
    id: role.id,
    name: role.role,
  }));
  if (isCheckingPermissions)
    return (
      <SettingsAccessPage
        access={capabilityCheckFailed ? "error" : "checking"}
        titleKey="settings:workflows.title"
        descriptionKey="settings:workflows.description"
      />
    );
  return (
    <div className={SETTINGS_WIDE_PAGE_CLASS}>
      {workflowId ? (
        <WorkflowDetailView
          key={`${workspace?.id ?? ""}:${workflowId}:${session?.session?.id ?? ""}`}
          workspaceId={workspace?.id}
          workflowId={workflowId}
          canManage={canManage}
          states={states}
          roles={roleOptions}
          projects={projectOptions}
          onBack={() =>
            void navigate({
              to: routes.workflowSettings.path,
              search: { workflowId: undefined },
            })
          }
        />
      ) : (
        <WorkflowListView
          workspaceId={workspace?.id}
          canManage={canManage}
          projects={projectOptions}
          onOpen={(id) =>
            void navigate({
              to: routes.workflowSettings.path,
              search: { workflowId: id },
            })
          }
        />
      )}
    </div>
  );
}

function WorkflowListView({
  workspaceId,
  canManage,
  projects,
  onOpen,
}: {
  workspaceId: string | undefined;
  canManage: boolean;
  projects: NamedOption[];
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const list = useQuery({
    queryKey: ["workflows", workspaceId],
    queryFn: () => getWorkflows(workspaceId ?? ""),
    enabled: Boolean(workspaceId),
  });
  const listPlaceholder = useDelayedPending(list.isLoading || !workspaceId, {
    releaseNow:
      Boolean(workspaceId) && list.isSuccess && list.data.length === 0,
  });
  const [creating, setCreating] = useState(false);
  if (isForbiddenError(list.error)) return <NoAccessPage />;
  return (
    <>
      <PageTitle title={t("settings:workflows.title")} />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <h1 className="font-semibold text-xl/7">
            {t("settings:workflows.title")}
          </h1>
          <p className="max-w-2xl text-muted-foreground text-sm">
            {t("settings:workflows.description")}
          </p>
        </div>
        {canManage ? (
          <Button disabled={!workspaceId} onClick={() => setCreating(true)}>
            <Plus aria-hidden="true" />
            {t("settings:workflows.new")}
          </Button>
        ) : null}
      </div>
      <CabTemplatePanel
        workspaceId={workspaceId}
        canManage={canManage}
        projects={projects}
      />
      {!canManage ? (
        <Alert variant="info">
          <AlertTitle>{t("settings:workflows.readOnlyTitle")}</AlertTitle>
          <AlertDescription>
            {t("settings:workflows.readOnlyDescription")}
          </AlertDescription>
        </Alert>
      ) : null}
      {!list.isError && (list.isLoading || !workspaceId || listPlaceholder) ? (
        <LoadingStatus
          visible={listPlaceholder}
          label={t("settings:workflows.loading")}
        >
          <div className="space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        </LoadingStatus>
      ) : list.isError ? (
        <Alert variant="error">
          <AlertTitle>{t("settings:workflows.loadErrorTitle")}</AlertTitle>
          <AlertDescription>
            {t("settings:workflows.loadErrorDescription")}
            <Button className="w-fit" onClick={() => void list.refetch()}>
              <RefreshCw aria-hidden="true" />
              {t("common:actions.retry")}
            </Button>
          </AlertDescription>
        </Alert>
      ) : list.data?.length ? (
        <Card>
          <CardContent className="p-0">
            <Table
              aria-label={t("settings:workflows.title")}
              scrollLabel={t("settings:workflows.title")}
            >
              <TableHeader>
                <TableRow>
                  <TableHead>{t("settings:workflows.list.name")}</TableHead>
                  <TableHead>{t("settings:workflows.list.key")}</TableHead>
                  <TableHead>{t("settings:workflows.list.active")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data.map((workflow) => (
                  <TableRow key={workflow.id}>
                    <TableCell>
                      <Button
                        variant="link"
                        size="sm"
                        className="h-auto p-0"
                        onClick={() => onOpen(workflow.id)}
                      >
                        {workflow.name}
                      </Button>
                    </TableCell>
                    <TableCell className="font-mono">{workflow.key}</TableCell>
                    <TableCell>
                      {workflow.activeVersionId ? (
                        <Badge variant="success">
                          {t("settings:workflows.status.active")}
                        </Badge>
                      ) : (
                        <Badge variant="secondary">
                          {t("settings:workflows.list.notPublished")}
                        </Badge>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardContent className="p-0">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>{t("settings:workflows.emptyTitle")}</EmptyTitle>
                <EmptyDescription>
                  {t("settings:workflows.emptyDescription")}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </CardContent>
        </Card>
      )}
      {workspaceId ? (
        <CreateWorkflowDialog
          workspaceId={workspaceId}
          open={creating}
          onOpenChange={setCreating}
          onCreated={onOpen}
        />
      ) : null}
    </>
  );
}

function CreateWorkflowDialog({
  workspaceId,
  open,
  onOpenChange,
  onCreated,
}: {
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (id: string) => void;
}) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const { data: session } = authClient.useSession();
  const currentSession = useRef(session);
  currentSession.current = session;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: async () => {
      const userId = session?.user?.id;
      const sessionId = session?.session?.id;
      const workflow = await createWorkflow({
        workspaceId,
        key: key.trim(),
        name: name.trim(),
      });
      return { workflow, userId, sessionId, workspaceId };
    },
    meta: {
      audits: {
        targets: (
          _: unknown,
          result: { workflow: { id: string }; workspaceId: string },
        ) =>
          auditEntity("workflow", result.workflow.id, {
            kind: "workspace",
            workspaceId: result.workspaceId,
          }),
      },
    },
    onSuccess: async ({ workflow, userId, sessionId }) => {
      await cache.invalidateQueries({ queryKey: ["workflows"] });
      if (
        !mounted.current ||
        currentSession.current?.user?.id !== userId ||
        currentSession.current?.session?.id !== sessionId
      )
        return;
      setKey("");
      setName("");
      toast.success(t("common:actions.saved"));
      onOpenChange(false);
      onCreated(workflow.id);
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!create.isPending) {
          if (!next) create.reset();
          onOpenChange(next);
        }
      }}
    >
      <DialogContent closeLabel={t("common:actions.close")}>
        <DialogHeader>
          <DialogTitle>{t("settings:workflows.create.title")}</DialogTitle>
          <DialogDescription>
            {t("settings:workflows.create.description")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-6">
          <div className="space-y-2">
            <Label htmlFor="workflow-name">
              {t("settings:workflows.create.name")}
            </Label>
            <Input
              id="workflow-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="workflow-key">
              {t("settings:workflows.create.key")}
            </Label>
            <Input
              id="workflow-key"
              value={key}
              onChange={(event) => setKey(event.target.value)}
            />
          </div>
          {create.isError ? (
            <Alert variant="error" role="alert">
              <AlertDescription>
                {create.error instanceof HttpError &&
                create.error.status === 409
                  ? t("settings:workflows.create.keyTaken")
                  : t("settings:workflows.create.error")}
              </AlertDescription>
            </Alert>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={create.isPending}
            onClick={() => onOpenChange(false)}
          >
            {t("common:actions.cancel")}
          </Button>
          <SaveButton
            disabled={(!key.trim() || !name.trim()) && !create.isPending}
            pending={create.isPending}
            success={false}
            savedLabel={t("common:actions.saved")}
            workingLabel={t("common:actions.saving")}
            announceSuccess={false}
            onClick={() => create.mutate()}
          >
            {t("settings:workflows.create.submit")}
          </SaveButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function WorkflowDetailView({
  workspaceId,
  workflowId,
  canManage,
  states,
  roles,
  projects,
  onBack,
}: {
  workspaceId: string | undefined;
  workflowId: string;
  canManage: boolean;
  states: NamedOption[];
  roles: NamedOption[];
  projects: NamedOption[];
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const detail = useQuery({
    queryKey: ["workflows", "detail", workflowId],
    queryFn: () => getWorkflow(workflowId),
  });
  // `null` until the first edit; then the full transition set a "Save draft" sends.
  const [working, setWorking] = useState<WorkflowTransitionInput[] | null>(
    null,
  );
  const [adding, setAdding] = useState(false);
  const [draftSaved, setDraftSaved] = useState(false);
  useEffect(() => {
    if (!draftSaved) return;
    const timer = setTimeout(() => setDraftSaved(false), SAVE_FEEDBACK_HOLD_MS);
    return () => clearTimeout(timer);
  }, [draftSaved]);
  const [validating, setValidating] = useState<{
    number: number;
    report: WorkflowValidation | undefined;
    generation: number;
  } | null>(null);
  const validationGeneration = useRef(0);
  const workflow = detail.data;
  const detailPlaceholder = useDelayedPending(detail.isLoading || !workflow);
  const latest = workflow?.versions.reduce<
    WorkflowDetail["versions"][number] | undefined
  >(
    (best, version) => (!best || version.number > best.number ? version : best),
    undefined,
  );
  const baseTransitions = (latest?.transitions ?? []).map(toTransitionInput);
  const shown = working ?? baseTransitions;
  // A transition has no id of its own once edited; an identical twin gets "#2", "#3"...
  const seen = new Map<string, number>();
  const rowKeys = shown.map((transition) => {
    const base = `${transition.fromStateTemplateId}>${transition.toStateTemplateId}:${transition.roleId}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return `${base}#${count}`;
  });
  const stateName = (id: string | null) =>
    id === null
      ? t("settings:workflows.transitions.anyState")
      : (states.find((state) => state.id === id)?.name ?? id);
  const roleName = (id: string | null) =>
    id === null
      ? t("settings:workflows.transitions.anyRole")
      : (roles.find((role) => role.id === id)?.name ?? id);

  const publish = useMutation({
    mutationFn: async (number: number) => {
      const version = await publishWorkflowVersion({ id: workflowId, number });
      return { version, workflowId, workspaceId: workspaceId ?? "" };
    },
    meta: { audits: { targets: workflowTarget } },
    onSuccess: async ({ version }) => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: ["workflows"] }),
        cache.invalidateQueries({ queryKey: ["work-item-types"] }),
        cache.invalidateQueries({ queryKey: ["work-items", "transitions"] }),
      ]);
      if (!mounted.current) return;
      validationGeneration.current += 1;
      setValidating(null);
      toast.success(
        t("settings:workflows.published", { number: version.number }),
      );
    },
  });
  const validate = useMutation({
    mutationFn: ({ number }: { number: number; generation: number }) =>
      previewWorkflowPublication({ id: workflowId, number }),
    onSuccess: (report, { number, generation }) => {
      if (!mounted.current || generation !== validationGeneration.current)
        return;
      // A fresh report supersedes any earlier refused attempt on this dialog.
      publish.reset();
      setValidating({ number, report, generation });
    },
  });
  const startValidation = (number: number) => {
    const generation = validationGeneration.current + 1;
    validationGeneration.current = generation;
    validate.mutate({ number, generation });
  };
  const closeValidation = () => {
    validationGeneration.current += 1;
    setValidating(null);
  };
  const saveDraft = useMutation({
    mutationFn: async () => {
      const savedWorking = working;
      const version = await createWorkflowVersion({
        id: workflowId,
        transitions: savedWorking ?? [],
      });
      return {
        version,
        savedWorking,
        workflowId,
        workspaceId: workspaceId ?? "",
      };
    },
    meta: { audits: { targets: workflowTarget } },
    onSuccess: async ({ version, savedWorking }) => {
      await cache.invalidateQueries({ queryKey: ["workflows"] });
      if (!mounted.current) return;
      setWorking((current) => (current === savedWorking ? null : current));
      setDraftSaved(true);
      toast.success(
        t("settings:workflows.draftSaved", { number: version.number }),
      );
      startValidation(version.number);
    },
  });
  // Publish refusals surface inside the still-open validation dialog (#1462),
  // not the page-level error band — the dialog keeps its draft and focus.
  const failed = [detail, saveDraft, ...(validating ? [] : [validate])].find(
    (operation) => operation.isError,
  );
  if (isForbiddenError(detail.error)) return <NoAccessPage />;

  return (
    <>
      <PageTitle title={t("settings:workflows.title")} />
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <Button variant="ghost" size="xs" onClick={onBack}>
            <ChevronLeft aria-hidden="true" />
            {t("settings:workflows.back")}
          </Button>
          <h1 className="font-semibold text-xl/7">
            {workflow?.name ?? t("settings:workflows.title")}
          </h1>
          {workflow ? (
            <p className="font-mono text-muted-foreground text-sm">
              {workflow.key}
            </p>
          ) : null}
        </div>
      </div>
      {failed ? (
        <Alert variant="error" role="alert">
          <AlertTitle>{t("settings:workflows.errorTitle")}</AlertTitle>
          <AlertDescription>
            {failed.error instanceof HttpError
              ? failed.error.message
              : t("settings:workflows.errorDescription")}
            {detail.isError ? (
              <Button className="w-fit" onClick={() => void detail.refetch()}>
                <RefreshCw aria-hidden="true" />
                {t("common:actions.retry")}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {detail.isLoading ||
      !workflow ||
      (detailPlaceholder && !detail.isError) ? (
        detail.isError ? null : (
          <LoadingStatus
            visible={detailPlaceholder}
            label={t("settings:workflows.loading")}
          >
            <div className="space-y-3">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          </LoadingStatus>
        )
      ) : (
        <>
          {workspaceId && workflow.workspaceId === workspaceId ? (
            <Suspense fallback={null}>
              <SettingsHistory
                target={{
                  kind: "entity",
                  type: "workflow",
                  id: workflow.id,
                  scope: { kind: "workspace", workspaceId },
                }}
              />
            </Suspense>
          ) : null}
          <section className="space-y-3">
            <h2 className="font-medium text-lg">
              {t("settings:workflows.versions.title")}
            </h2>
            <Card>
              <CardContent className="p-0">
                <Table
                  aria-label={t("settings:workflows.versions.title")}
                  scrollLabel={t("settings:workflows.versions.title")}
                >
                  <TableHeader>
                    <TableRow>
                      <TableHead>
                        {t("settings:workflows.versions.number")}
                      </TableHead>
                      <TableHead>
                        {t("settings:workflows.versions.status")}
                      </TableHead>
                      <TableHead>
                        {t("settings:workflows.versions.transitions")}
                      </TableHead>
                      <TableHead className="text-end">
                        <span className="sr-only">
                          {t("settings:workflows.versions.actions")}
                        </span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...workflow.versions]
                      .sort((a, b) => b.number - a.number)
                      .map((version) => {
                        const status = versionStatus(workflow, version);
                        return (
                          <TableRow key={version.id}>
                            <TableCell>v{version.number}</TableCell>
                            <TableCell>
                              <Badge variant={STATUS_VARIANT[status]}>
                                {t(`settings:workflows.status.${status}`)}
                              </Badge>
                            </TableCell>
                            <TableCell>{version.transitions.length}</TableCell>
                            <TableCell className="text-end">
                              {status === "draft" && canManage ? (
                                <Button
                                  variant="outline"
                                  size="xs"
                                  disabled={validate.isPending}
                                  onClick={() =>
                                    startValidation(version.number)
                                  }
                                >
                                  {t("settings:workflows.versions.validate")}
                                </Button>
                              ) : null}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </section>
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-1">
                <h2 className="font-medium text-lg">
                  {t("settings:workflows.transitions.title")}
                </h2>
                <p className="text-muted-foreground text-sm">
                  {latest
                    ? t("settings:workflows.transitions.basedOn", {
                        number: latest.number,
                      })
                    : t("settings:workflows.transitions.none")}
                </p>
              </div>
              {canManage ? (
                <div className="flex items-center gap-2">
                  {working || draftSaved ? (
                    <>
                      {working && (
                        <Badge variant="warning">
                          {t("settings:workflows.transitions.unsaved")}
                        </Badge>
                      )}
                      {working && (
                        <Button
                          variant="outline"
                          disabled={saveDraft.isPending}
                          onClick={() => setWorking(null)}
                        >
                          {t("settings:workflows.transitions.discard")}
                        </Button>
                      )}
                      <SaveButton
                        disabled={!working && !saveDraft.isPending}
                        pending={saveDraft.isPending}
                        success={draftSaved && !working}
                        savedLabel={t("common:actions.saved")}
                        workingLabel={t("common:actions.saving")}
                        announceSuccess={false}
                        onClick={() => {
                          if (working) {
                            setDraftSaved(false);
                            saveDraft.mutate();
                          }
                        }}
                      >
                        {t("settings:workflows.transitions.saveDraft")}
                      </SaveButton>
                    </>
                  ) : null}
                  <Button variant="outline" onClick={() => setAdding(true)}>
                    <Plus aria-hidden="true" />
                    {t("settings:workflows.transitions.add")}
                  </Button>
                </div>
              ) : null}
            </div>
            {shown.length === 0 ? (
              <Card>
                <CardContent className="p-0">
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>
                        {t("settings:workflows.transitions.emptyTitle")}
                      </EmptyTitle>
                      <EmptyDescription>
                        {t("settings:workflows.transitions.emptyDescription")}
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                </CardContent>
              </Card>
            ) : (
              <Card>
                <CardContent className="p-0">
                  <Table
                    aria-label={t("settings:workflows.transitions.title")}
                    scrollLabel={t("settings:workflows.transitions.title")}
                  >
                    <TableHeader>
                      <TableRow>
                        <TableHead>
                          {t("settings:workflows.transitions.from")}
                        </TableHead>
                        <TableHead>
                          {t("settings:workflows.transitions.to")}
                        </TableHead>
                        <TableHead>
                          {t("settings:workflows.transitions.role")}
                        </TableHead>
                        <TableHead>
                          {t("settings:workflows.transitions.rules")}
                        </TableHead>
                        <TableHead className="text-end">
                          <span className="sr-only">
                            {t("settings:workflows.versions.actions")}
                          </span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {shown.map((transition, index) => (
                        <TableRow
                          // The set has no natural key: a transition is its own identity.
                          key={rowKeys[index]}
                        >
                          <TableCell>
                            {stateName(transition.fromStateTemplateId)}
                          </TableCell>
                          <TableCell>
                            {stateName(transition.toStateTemplateId)}
                          </TableCell>
                          <TableCell>{roleName(transition.roleId)}</TableCell>
                          <TableCell>
                            <div className="flex flex-wrap gap-1">
                              {transition.requiresApproval ? (
                                <Badge variant="info">
                                  {t("settings:workflows.transitions.approval")}
                                </Badge>
                              ) : null}
                              {transition.requiresCab ? (
                                <Badge variant="info">
                                  {t("settings:workflows.transitions.cab")}
                                </Badge>
                              ) : null}
                              {transition.guards.length > 0 ? (
                                <Badge variant="outline">
                                  {t("settings:workflows.transitions.guards", {
                                    count: transition.guards.length,
                                  })}
                                </Badge>
                              ) : null}
                              {transition.notePolicy !== "none" ? (
                                <Badge variant="outline">
                                  {t(
                                    `settings:workflows.notePolicy.${transition.notePolicy}`,
                                  )}
                                </Badge>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell className="text-end">
                            {canManage ? (
                              <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label={t(
                                  "settings:workflows.transitions.remove",
                                  {
                                    from: stateName(
                                      transition.fromStateTemplateId,
                                    ),
                                    to: stateName(transition.toStateTemplateId),
                                  },
                                )}
                                onClick={() =>
                                  setWorking(
                                    shown.filter((_, other) => other !== index),
                                  )
                                }
                              >
                                <Trash2 aria-hidden="true" />
                              </Button>
                            ) : null}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            )}
          </section>
          <WorkflowAddTransitionDialog
            open={adding}
            onOpenChange={setAdding}
            states={states}
            roles={roles}
            onAdd={(transition) => setWorking([...shown, transition])}
          />
          <WorkflowValidationDialog
            open={validating !== null}
            onOpenChange={(open) => {
              if (!open) closeValidation();
            }}
            versionNumber={validating?.number ?? 0}
            report={validating?.report}
            states={states}
            roles={roles}
            projects={projects}
            canPublish={canManage}
            publishing={publish.isPending}
            onPublish={() => {
              if (validating && !validate.isPending)
                publish.mutate(validating.number);
            }}
            publishError={publish.isError ? publish.error : null}
            refreshError={
              validating && validate.isError ? validate.error : null
            }
            refreshingPreview={validate.isPending}
            onRefreshPreview={() => {
              if (validating && !publish.isPending)
                startValidation(validating.number);
            }}
          />
        </>
      )}
    </>
  );
}
