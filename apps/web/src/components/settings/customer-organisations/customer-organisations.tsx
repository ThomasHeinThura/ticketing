import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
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
  LoadingStatus,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useDelayedPending,
} from "@taskdesk/ui";
import { Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import { OrganisationProfileEditor } from "@/components/god-mode/organisation-profile-editor";
import PageTitle from "@/components/page-title";
import {
  isForbiddenError,
  useSettingsAccess,
} from "@/components/settings/settings-access";
import { SettingsAccessPage } from "@/components/settings/settings-access-page";
import { SETTINGS_WIDE_PAGE_CLASS } from "@/components/settings/settings-surface";
import {
  listManageableOrganisations,
  type ManagedOrganisation,
  setWorkspaceOrganisationStatus,
  type WorkspaceOrganisationProfile,
} from "@/fetchers/customer-organisation";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { HttpError } from "@/lib/http-error";
import { routes } from "@/lib/routes";
import { toast } from "@/lib/toast";

export const managedOrganisationsKey = (workspaceId: string) =>
  ["customer-organisations-manage", workspaceId] as const;

const toProfile = (row: ManagedOrganisation): WorkspaceOrganisationProfile => ({
  id: row.id,
  key: row.key,
  name: row.name,
  active: row.status === "active",
  portalAccess: row.portalAccess,
  defaultCustomerVisibility: row.defaultCustomerVisibility,
  profileEtag: row.profileEtag,
});

/**
 * `docs/screens.md` "Workspace — customer organisations": the organisations this workspace
 * created, serves or holds a catalogue assignment for. A manager creates, edits and suspends the
 * ones created here that no other workspace serves; delete, domains, portal access, quota and
 * single sign-on stay with an instance admin (CP-24).
 */
export function CustomerOrganisations() {
  const access = useSettingsAccess((permission) =>
    permission.canManageOrganisations(),
  );
  if (access !== "allowed")
    return (
      <SettingsAccessPage
        access={access}
        titleKey="customerOrganisations:title"
        descriptionKey="customerOrganisations:description"
      />
    );
  return <CustomerOrganisationsContent />;
}

function CustomerOrganisationsContent() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: workspace, isLoading: workspaceLoading } = useActiveWorkspace();
  const { canInviteUsers } = useWorkspacePermission();
  const canInvite = canInviteUsers();
  const workspaceId = workspace?.id ?? "";
  const list = useQuery({
    queryKey: managedOrganisationsKey(workspaceId),
    queryFn: () => listManageableOrganisations(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const [editing, setEditing] = useState<ManagedOrganisation | "new" | null>(
    null,
  );
  const [statusTarget, setStatusTarget] = useState<ManagedOrganisation | null>(
    null,
  );
  const [statusError, setStatusError] = useState<string | null>(null);
  const status = useMutation({
    mutationFn: (row: ManagedOrganisation) =>
      setWorkspaceOrganisationStatus(
        workspaceId,
        row.id,
        row.status === "active" ? "suspend" : "unsuspend",
        row.profileEtag,
      ),
    onSuccess: async (profile) => {
      setStatusTarget(null);
      toast.success(
        t(
          profile.active
            ? "godModeOrganisations:organisationUnsuspended"
            : "godModeOrganisations:organisationSuspended",
        ),
      );
      await queryClient.invalidateQueries({
        queryKey: managedOrganisationsKey(workspaceId),
      });
    },
    onError: async (error) => {
      setStatusError(
        t(
          error instanceof HttpError && error.status === 409
            ? "godModeOrganisations:profileConflict"
            : error instanceof HttpError &&
                error.message === "managed_by_instance_admin"
              ? "customerOrganisations:errors.adminManaged"
              : "customerOrganisations:errors.statusFailed",
        ),
      );
      setStatusTarget(null);
      await queryClient.invalidateQueries({
        queryKey: managedOrganisationsKey(workspaceId),
      });
    },
  });
  const loading = workspaceLoading || list.isLoading;
  const placeholderVisible = useDelayedPending(loading, {
    releaseNow:
      !loading && list.isSuccess && list.data.organisations.length === 0,
  });

  if (isForbiddenError(list.error)) return <NoAccessPage />;
  const rows = list.data?.organisations ?? [];
  const createEnabled = list.data?.createEnabled === true;
  const closeEditor = () => setEditing(null);
  const saved = async () => {
    await queryClient.invalidateQueries({
      queryKey: managedOrganisationsKey(workspaceId),
    });
    closeEditor();
  };

  return (
    <>
      <PageTitle title={t("customerOrganisations:title")} />
      <div className={SETTINGS_WIDE_PAGE_CLASS}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-xl/7 font-semibold">
              {t("customerOrganisations:title")}
            </h1>
            <p className="max-w-2xl text-sm text-muted-foreground">
              {t("customerOrganisations:description")}
            </p>
          </div>
          {createEnabled ? (
            <Button onClick={() => setEditing("new")}>
              <Plus aria-hidden="true" />
              {t("customerOrganisations:create")}
            </Button>
          ) : null}
        </div>
        {list.isSuccess && !createEnabled ? (
          <p className="text-sm text-muted-foreground">
            {t("customerOrganisations:createDisabled")}
          </p>
        ) : null}
        {statusError ? (
          <Alert variant="error">
            <AlertDescription>{statusError}</AlertDescription>
          </Alert>
        ) : null}
        {list.isError ? (
          <Alert variant="error">
            <AlertTitle>{t("customerOrganisations:loadErrorTitle")}</AlertTitle>
            <AlertDescription>
              {t("customerOrganisations:loadErrorDescription")}
              <Button className="w-fit" onClick={() => void list.refetch()}>
                <RefreshCw aria-hidden="true" />
                {t("common:actions.retry")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : loading ? (
          <LoadingStatus
            visible={placeholderVisible}
            label={t("customerOrganisations:loading")}
          >
            <Skeleton className="h-24 w-full" />
          </LoadingStatus>
        ) : rows.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{t("customerOrganisations:emptyTitle")}</EmptyTitle>
              <EmptyDescription>
                {t(
                  createEnabled
                    ? "customerOrganisations:emptyCreate"
                    : "customerOrganisations:emptyAskAdmin",
                )}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Table scrollLabel={t("customerOrganisations:title")}>
            <TableHeader>
              <TableRow>
                <TableHead>{t("customerOrganisations:columns.name")}</TableHead>
                <TableHead>
                  {t("customerOrganisations:columns.status")}
                </TableHead>
                <TableHead>
                  {t("customerOrganisations:columns.projects")}
                </TableHead>
                <TableHead>
                  {t("customerOrganisations:columns.customers")}
                </TableHead>
                <TableHead className="text-right">
                  {t("customerOrganisations:columns.actions")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>
                    <div className="font-medium">{row.name}</div>
                    <div className="text-xs text-muted-foreground">
                      {row.key}
                    </div>
                  </TableCell>
                  <TableCell>
                    <div className="space-y-1">
                      <Badge
                        variant={
                          row.status === "active" ? "success" : "secondary"
                        }
                      >
                        {t(`customerOrganisations:status.${row.status}`)}
                      </Badge>
                      {row.portalAccess ? null : (
                        <p className="text-xs text-muted-foreground">
                          {t("customerOrganisations:waitingForAdmin")}
                        </p>
                      )}
                      {row.identityManaged ? (
                        <p className="text-xs text-muted-foreground">
                          {t("customerOrganisations:ssoManaged")}
                        </p>
                      ) : null}
                      {row.editable ? null : (
                        <p className="text-xs text-muted-foreground">
                          {t("customerOrganisations:managedByAdmin")}
                        </p>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="tabular-nums">
                    {row.projectCount}
                  </TableCell>
                  <TableCell className="tabular-nums">
                    {row.customerCount}
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex flex-wrap justify-end gap-2">
                      {row.editable ? (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => setEditing(row)}
                          >
                            {t("customerOrganisations:actions.edit")}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={status.isPending}
                            onClick={() => {
                              setStatusError(null);
                              setStatusTarget(row);
                            }}
                          >
                            {t(
                              row.status === "active"
                                ? "customerOrganisations:actions.suspend"
                                : "customerOrganisations:actions.unsuspend",
                            )}
                          </Button>
                        </>
                      ) : null}
                      {canInvite && row.status === "active" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          render={
                            <Link
                              to={routes.customerInvitations.path}
                              search={{ organisation: row.id }}
                            />
                          }
                        >
                          {t("customerOrganisations:actions.invite")}
                        </Button>
                      ) : null}
                      {row.projectCount > 0 ? (
                        <Button
                          size="sm"
                          variant="outline"
                          render={<Link to={routes.agentHome.path} />}
                        >
                          {t("customerOrganisations:actions.openProjects")}
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <p className="text-sm text-muted-foreground">
          {t("customerOrganisations:deleteNote")}
        </p>
      </div>
      {editing && workspace ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) closeEditor();
          }}
        >
          <DialogContent
            className="sm:max-w-2xl"
            closeLabel={t("common:actions.close")}
          >
            <DialogTitle className="sr-only">
              {t(
                editing === "new"
                  ? "customerOrganisations:create"
                  : "customerOrganisations:actions.edit",
              )}
            </DialogTitle>
            <div className="p-6">
              <OrganisationProfileEditor
                mode="workspace"
                workspaceId={workspace.id}
                organisation={editing === "new" ? null : toProfile(editing)}
                onSaved={saved}
                onReload={async () => {
                  await list.refetch();
                  closeEditor();
                }}
              />
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
      {statusTarget ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !status.isPending) setStatusTarget(null);
          }}
        >
          <DialogContent closeLabel={t("common:actions.close")}>
            <DialogHeader>
              <DialogTitle>
                {t(
                  statusTarget.status === "active"
                    ? "godModeOrganisations:suspendConfirmTitle"
                    : "godModeOrganisations:unsuspendConfirmTitle",
                )}
              </DialogTitle>
              <DialogDescription>
                {t(
                  statusTarget.status === "active"
                    ? "godModeOrganisations:suspendConfirmDescription"
                    : "godModeOrganisations:unsuspendConfirmDescription",
                )}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                variant="outline"
                disabled={status.isPending}
                onClick={() => setStatusTarget(null)}
              >
                {t("common:actions.cancel")}
              </Button>
              <Button
                disabled={status.isPending}
                onClick={() => status.mutate(statusTarget)}
              >
                {t(
                  statusTarget.status === "active"
                    ? "godModeOrganisations:suspendConfirm"
                    : "godModeOrganisations:unsuspendConfirm",
                )}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
