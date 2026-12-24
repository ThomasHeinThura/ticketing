import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  LoadingStatus,
  ScrollOwnerProvider,
  Separator,
  SidebarTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useDelayedPending,
} from "@taskdesk/ui";
import { CheckCircle, Loader2, Mail, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ActionTooltip } from "@/components/common/action-tooltip";
import Layout from "@/components/common/layout";
import PageTitle from "@/components/page-title";
import activateWorkspace from "@/fetchers/workspace/activate-workspace";
import useAcceptInvitation from "@/hooks/mutations/workspace-user/use-accept-invitation";
import useRejectInvitation from "@/hooks/mutations/workspace-user/use-reject-invitation";
import { usePendingInvitations } from "@/hooks/queries/invitation/use-pending-invitations";
import { cn } from "@/lib/cn";
import { formatDateMedium } from "@/lib/format";
import { toast } from "@/lib/toast";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/invitations",
)({
  component: InvitationsPage,
});

function InvitationsPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const {
    data: invitations = [],
    isLoading,
    isSuccess,
    isError,
    refetch,
  } = usePendingInvitations();
  const placeholderVisible = useDelayedPending(isLoading, {
    releaseNow: isSuccess && invitations.length === 0,
  });
  const [acceptingId, setAcceptingId] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const acceptInvitationMutation = useAcceptInvitation();
  const rejectInvitationMutation = useRejectInvitation();

  const handleAcceptInvitation = async (
    invitationId: string,
    organizationId: string,
  ) => {
    setAcceptingId(invitationId);
    try {
      const data = await acceptInvitationMutation.mutateAsync({
        invitationId,
      });

      // S8a: native replacement for authClient.organization.setActive().
      // The invitation shape is S6a's native one (PR #112): `workspaceId`, and
      // `mutateAsync` throws rather than returning an `error` field, so the
      // pre-#112 `if (error)` branch this commit used to carry is gone.
      await activateWorkspace(data.invitation.workspaceId || organizationId);

      toast.success(t("invitations:toast.acceptSuccess"));

      await queryClient.invalidateQueries({
        queryKey: ["invitations", "pending"],
      });

      navigate({ to: "/agent" });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("invitations:toast.acceptError"),
      );
    } finally {
      setAcceptingId(null);
    }
  };

  const handleRejectInvitation = async (invitationId: string) => {
    setRejectingId(invitationId);
    try {
      await rejectInvitationMutation.mutateAsync({ invitationId });

      toast.success(t("invitations:toast.rejectSuccess"));

      await queryClient.invalidateQueries({
        queryKey: ["invitations", "pending"],
      });
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("invitations:toast.rejectError"),
      );
    } finally {
      setRejectingId(null);
    }
  };

  const getExpiryStatus = (expiresAt: string) => {
    const expiryDate = new Date(expiresAt);
    const now = new Date();
    const daysDiff = Math.ceil(
      (expiryDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24),
    );

    const formattedDate = formatDateMedium(expiresAt);

    if (daysDiff <= 1) {
      return {
        label: `${formattedDate}`,
        variant: "destructive" as const,
        isUrgent: true,
      };
    }
    if (daysDiff <= 3) {
      return {
        label: `${formattedDate}`,
        variant: "secondary" as const,
        isUrgent: true,
      };
    }
    return {
      label: formattedDate,
      variant: null,
      isUrgent: false,
    };
  };

  return (
    <>
      <PageTitle title={t("invitations:pageTitle")} />
      <Layout>
        <Layout.Header>
          <div className="flex items-center gap-1 w-full">
            <SidebarTrigger
              className="-ml-1 h-6 w-6"
              toggleLabel={t("common:a11y.toggleSidebar")}
            />
            <Separator
              orientation="vertical"
              className="mx-1.5 data-[orientation=vertical]:h-2.5"
            />
            <h1 className="text-xs text-card-foreground">
              {t("invitations:pendingInvitations")}
            </h1>
          </div>
        </Layout.Header>
        <Layout.Content className="overflow-y-auto" data-scroll-owner="page">
          <ScrollOwnerProvider>
            <div className="p-6 space-y-6">
              {isLoading || placeholderVisible ? (
                <LoadingStatus
                  visible={placeholderVisible}
                  label={t("common:empty.loading")}
                >
                  <div
                    className="flex items-center justify-center py-20"
                    style={{
                      visibility: placeholderVisible ? "visible" : "hidden",
                    }}
                  >
                    <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                  </div>
                </LoadingStatus>
              ) : isError ? (
                <Alert variant="error" role="alert">
                  <AlertDescription>
                    {t("invitations:loadFailed")}
                  </AlertDescription>
                  <Button variant="outline" onClick={() => void refetch()}>
                    {t("common:retry")}
                  </Button>
                </Alert>
              ) : invitations.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-20 text-center">
                  <div className="flex h-16 w-16 items-center justify-center rounded-full bg-muted/50 mb-4">
                    <Mail className="h-8 w-8 text-muted-foreground" />
                  </div>
                  <h2 className="text-base font-semibold mb-2">
                    {t("invitations:noPendingTitle")}
                  </h2>
                  <p className="text-sm text-muted-foreground max-w-md">
                    {t("invitations:noPendingDescription")}
                  </p>
                </div>
              ) : (
                <div className="rounded-2xl border border-border bg-card shadow-xs/5">
                  <Table
                    scrollLabel={t("invitations:pendingInvitations")}
                    className="tabular-nums"
                  >
                    <TableHeader>
                      <TableRow className="border-b">
                        <TableHead className="font-semibold">
                          {t("invitations:table.workspace")}
                        </TableHead>
                        <TableHead className="font-semibold">
                          {t("invitations:table.invitedBy")}
                        </TableHead>
                        <TableHead className="font-semibold">
                          {t("team:inviteModal.roleLabel")}
                        </TableHead>
                        <TableHead className="font-semibold">
                          {t("invitations:table.expires")}
                        </TableHead>
                        <TableHead className="w-[100px]">
                          <span className="sr-only">
                            {t("team:membersTable.columns.actions")}
                          </span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {invitations.map((invitation) => {
                        const expiryStatus = getExpiryStatus(
                          invitation.expiresAt,
                        );
                        const isAccepting = acceptingId === invitation.id;
                        const isRejecting = rejectingId === invitation.id;
                        const isProcessing = isAccepting || isRejecting;

                        return (
                          <TableRow
                            key={invitation.id}
                            className={cn(
                              expiryStatus.isUrgent &&
                                expiryStatus.variant === "destructive" &&
                                "bg-destructive/5",
                            )}
                          >
                            <TableCell className="font-medium">
                              {invitation.workspaceName}
                            </TableCell>
                            <TableCell className="text-muted-foreground text-sm">
                              {invitation.inviterName}
                            </TableCell>
                            <TableCell>
                              <Badge variant="outline">
                                {typeof invitation.role === "string" &&
                                invitation.role.trim()
                                  ? t(`team:roles.${invitation.role}`, {
                                      defaultValue: invitation.role,
                                    })
                                  : "—"}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              {expiryStatus.isUrgent && expiryStatus.variant ? (
                                <Badge
                                  variant={expiryStatus.variant}
                                  className="text-xs font-normal"
                                >
                                  {expiryStatus.label}
                                </Badge>
                              ) : (
                                <span className="text-sm text-muted-foreground">
                                  {expiryStatus.label}
                                </span>
                              )}
                            </TableCell>
                            <TableCell className="text-right">
                              <div className="flex items-center justify-end gap-1">
                                <ActionTooltip
                                  label={t("invitations:actions.acceptFor", {
                                    workspace: invitation.workspaceName,
                                  })}
                                >
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label={t(
                                      "invitations:actions.acceptFor",
                                      {
                                        workspace: invitation.workspaceName,
                                      },
                                    )}
                                    onClick={() =>
                                      handleAcceptInvitation(
                                        invitation.id,
                                        invitation.workspaceId,
                                      )
                                    }
                                    disabled={isProcessing}
                                  >
                                    {isAccepting ? (
                                      <Loader2
                                        className="size-4 animate-spin"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <CheckCircle
                                        className="size-4"
                                        aria-hidden="true"
                                      />
                                    )}
                                  </Button>
                                </ActionTooltip>
                                <ActionTooltip
                                  label={t("invitations:actions.rejectFor", {
                                    workspace: invitation.workspaceName,
                                  })}
                                >
                                  <Button
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label={t(
                                      "invitations:actions.rejectFor",
                                      {
                                        workspace: invitation.workspaceName,
                                      },
                                    )}
                                    onClick={() =>
                                      handleRejectInvitation(invitation.id)
                                    }
                                    disabled={isProcessing}
                                    className="text-muted-foreground hover:text-destructive"
                                  >
                                    {isRejecting ? (
                                      <Loader2
                                        className="size-4 animate-spin"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <X
                                        className="size-4"
                                        aria-hidden="true"
                                      />
                                    )}
                                  </Button>
                                </ActionTooltip>
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          </ScrollOwnerProvider>
        </Layout.Content>
      </Layout>
    </>
  );
}
