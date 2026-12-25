import { DEFAULT_ROLE_NAMES } from "@taskdesk/permissions";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  Menu,
  MenuItem,
  MenuPopup,
  MenuTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@taskdesk/ui";
import {
  CopyIcon,
  EllipsisIcon,
  MailIcon,
  RefreshCwIcon,
  ShieldIcon,
  TrashIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { PickerPopover } from "@/components/common/picker-popover";
import { InvitationResultCard } from "@/components/invitation/invitation-result-card";
import { NoEmailNotice } from "@/components/invitation/no-email-notice";
import inviteWorkspaceMember from "@/fetchers/workspace/invite-workspace-member";
import useCancelInvitation from "@/hooks/mutations/workspace-user/use-cancel-invitation";
import useDeleteWorkspaceUser from "@/hooks/mutations/workspace-user/use-delete-workspace-user";
import useUpdateWorkspaceUserRole from "@/hooks/mutations/workspace-user/use-update-workspace-user-role";
import useWorkspaceRoles from "@/hooks/queries/workspace/use-workspace-roles";
import { useCopyInvitationLink } from "@/hooks/use-copy-invitation-link";
import { useOpenPendingAction } from "@/hooks/use-open-pending-action";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { cn } from "@/lib/cn";
import { formatDateMedium } from "@/lib/format";
import { getInitials } from "@/lib/get-initials";
import { toast } from "@/lib/toast";
import queryClient from "@/query-client";
import type {
  WorkspaceUser,
  WorkspaceUserInvitation,
} from "@/types/workspace-user";
import { Avatar, AvatarFallback, AvatarImage } from "../avatar";
import { useAuth } from "../providers/auth-provider/hooks/use-auth";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

function validHistoryId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.trim().length > 0 &&
    id.length <= 200 &&
    !id.includes("\0")
  );
}

type Props = {
  workspaceId: string;
  invitations: WorkspaceUserInvitation[];
  users: WorkspaceUser[];
};

// Stable per-user pastel for the avatar fallback. Picks one of a curated set
// of Tailwind tone pairs from a cheap string hash so the same user keeps the
// same color across re-renders without server-side state.
export const AVATAR_TONES = [
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-violet-500/15 text-violet-600 dark:text-violet-300",
  "bg-indigo-500/15 text-indigo-600 dark:text-indigo-300",
] as const;

// Names that are NOT "truly custom": viewer/member/admin are seeded as
// editable workspace_role rows on every workspace creation, and owner is a
// static built-in. The Select already lists them as built-ins, so we filter
// them out of the custom-roles tail to avoid duplicate options.
const RESERVED_ROLE_NAMES = new Set<string>([...DEFAULT_ROLE_NAMES, "owner"]);

function toneFor(value: string): string {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash |= 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length];
}

function capitalize(value: string): string {
  if (!value) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function MembersTable({ workspaceId, invitations, users }: Props) {
  const { t } = useTranslation();
  const [invitationFilter, setInvitationFilter] = useState("all");
  const [history, setHistory] = useState<{
    id: string;
    targetUserId: string;
  } | null>(null);
  const [memberToDelete, setMemberToDelete] = useState<WorkspaceUser | null>(
    null,
  );
  const [resentInvitation, setResentInvitation] = useState<{
    id: string;
    email: string;
    expiresAt: string;
    delivered: boolean;
  } | null>(null);
  const [resendingId, setResendingId] = useState<string | null>(null);

  const { user: currentUser } = useAuth();
  const historyOpen = Boolean(
    history &&
      users.some(
        (member) =>
          member.id === history.targetUserId &&
          member.workspaceMemberId === history.id,
      ),
  );
  useEffect(() => {
    if (history && !historyOpen) setHistory(null);
  }, [history, historyOpen]);
  const { mutateAsync: deleteWorkspaceUser, isPending: isDeleting } =
    useDeleteWorkspaceUser();
  const { mutateAsync: cancelInvitation, isPending: isCancelling } =
    useCancelInvitation();
  const openPendingAction = useOpenPendingAction();
  const { mutateAsync: updateMemberRole } = useUpdateWorkspaceUserRole();
  const { copy: copyInvitationLink, copied: copiedFromMenu } =
    useCopyInvitationLink(workspaceId);
  const { data: allWorkspaceRoles = [] } = useWorkspaceRoles(workspaceId);
  const { canManageTeam, canRemoveMembers, canInviteUsers } =
    useWorkspacePermission();
  const canChangeRoles = Boolean(canManageTeam());
  const canRemove = Boolean(canRemoveMembers());
  const canInvite = Boolean(canInviteUsers());

  const customRoles = allWorkspaceRoles.filter(
    (role) => !RESERVED_ROLE_NAMES.has(role.role),
  );

  // Owner first, then everyone else (stable on ties so the original
  // listMembers order is preserved within each group).
  const sortedUsers = [...users].sort((a, b) => {
    if (a.role === b.role) return 0;
    if (a.role === "owner") return -1;
    if (b.role === "owner") return 1;
    return 0;
  });

  const pendingInvitations = invitations.filter(
    (inv) => inv.status !== "accepted" && inv.status !== "canceled",
  );
  const expiredCount = pendingInvitations.filter(
    (inv) => inv.expiresAt && new Date(inv.expiresAt).getTime() < Date.now(),
  ).length;
  const activePendingCount = pendingInvitations.length - expiredCount;
  const visibleInvitations = pendingInvitations.filter((invitation) => {
    const expired = Boolean(
      invitation.expiresAt &&
        new Date(invitation.expiresAt).getTime() < Date.now(),
    );
    return (
      invitationFilter === "all" ||
      (invitationFilter === "expired" ? expired : !expired)
    );
  });

  // S5 (issue #6, retrofit plan §3) shipped the userId-keyed native route --
  // PATCH /api/workspace/{workspaceId}/members/{userId}/role
  // (apps/api/src/workspace/controllers/update-workspace-member-role.ts) --
  // so this keys by `member.id`, which IS the user's own id on the native
  // member shape (see the WorkspaceUser type), not the plugin's
  // `workspace_member.id` row. The server refuses a new role of `"owner"`
  // and refuses to touch a target whose CURRENT role is `"owner"` (ownership
  // moves only through the transfer-ownership flow in workspace settings).
  // Neither case should reach this handler from the UI -- the Select never
  // offers `"owner"`, and an owner row renders as a read-only badge above --
  // but if either refusal reaches the client anyway, the server's message is
  // surfaced through the toast below rather than swallowed.
  const handleChangeRole = async (member: WorkspaceUser, role: string) => {
    if (role === member.role) return;
    try {
      await updateMemberRole({
        workspaceId,
        userId: member.id,
        role,
        workspaceMemberId: validHistoryId(member.workspaceMemberId)
          ? member.workspaceMemberId
          : null,
      });
      toast.success(t("team:membersTable.roleUpdateSuccess"));
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("team:membersTable.roleUpdateError"),
      );
    }
  };

  // The native route is DELETE /api/workspace/{workspaceId}/members/{userId}
  // and its path parameter is a USER ID. The plugin call this replaced --
  // authClient.organization.removeMember() -- took `memberIdOrEmail`, so an
  // email worked there; the repoint corrected `handleChangeRole` above (see its
  // comment on `member.id` being the user's own id on the native member shape)
  // and left this call still passing `email`, which the native route cannot
  // resolve. `id` on WorkspaceUser is the user id, the same field the role
  // change keys by. Regression-guarded in members-table.test.tsx.
  const handleDeleteMember = async () => {
    if (!memberToDelete) return;
    try {
      await deleteWorkspaceUser({
        workspaceId,
        userId: memberToDelete.id,
      });
      toast.success(t("team:membersTable.removeSuccess"));
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("team:membersTable.removeError"),
      );
    } finally {
      setMemberToDelete(null);
    }
  };

  // The in-place approval dialog is the single confirmation (PA-3): no pre-confirm.
  const handleCancelInvitation = async (
    invitationToCancel: WorkspaceUserInvitation,
  ) => {
    try {
      // Cancelling is only requested; the invitation stays until the requester
      // approves the pending action.
      const pendingAction = await cancelInvitation({
        invitationId: invitationToCancel.id,
        workspaceId,
      });
      await openPendingAction(pendingAction);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("team:membersTable.cancelInviteError"),
      );
    }
  };

  const handleResendInvitation = async (
    invitationToResend: WorkspaceUserInvitation,
  ) => {
    const resendRole =
      typeof invitationToResend.role === "string"
        ? invitationToResend.role.trim()
        : "";
    const isBuiltInStaffRole =
      resendRole === "admin" ||
      resendRole === "manager" ||
      resendRole === "lead" ||
      resendRole === "member" ||
      resendRole === "viewer";
    const roleInvalid =
      !resendRole ||
      resendRole === "owner" ||
      resendRole === "customer" ||
      (!isBuiltInStaffRole &&
        allWorkspaceRoles.length > 0 &&
        !allWorkspaceRoles.some((r) => r.role === resendRole));
    if (roleInvalid) {
      toast.error(t("team:membersTable.resendInvalidRole"));
      return;
    }

    setResendingId(invitationToResend.id);
    try {
      const resent = await inviteWorkspaceMember({
        workspaceId,
        email: invitationToResend.email,
        role: resendRole,
        resend: true,
      });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["workspace-invites", workspaceId],
        }),
        queryClient.invalidateQueries({
          queryKey: ["workspace", "full", workspaceId],
        }),
        queryClient.invalidateQueries({
          queryKey: ["workspace-users", workspaceId],
        }),
      ]);
      if ("delivered" in resent && resent.delivered !== false) {
        toast.success(t("team:membersTable.resendSuccess"));
      }
      if ("id" in resent) {
        setResentInvitation({
          id: resent.id,
          email: invitationToResend.email,
          expiresAt:
            typeof resent.expiresAt === "string" ? resent.expiresAt : "",
          delivered: Boolean(resent.delivered),
        });
      }
    } catch (error) {
      if (
        error instanceof Error &&
        /has no role named|owner role cannot be granted/i.test(error.message)
      ) {
        toast.error(t("team:membersTable.resendInvalidRole"));
      } else {
        toast.error(t("team:membersTable.resendError"));
      }
    } finally {
      setResendingId(null);
    }
  };

  // One role control per member row. Below sm it is rendered under the name
  // (like the Joined date) and the Role column is hidden, so a phone row keeps
  // the name readable instead of giving a whole column to the picker. Only one copy
  // is displayed at a time; the hidden one is `display: none`, which removes
  // it from the tab order and the accessibility tree.
  const renderMemberRole = (member: WorkspaceUser, showRoleSelect: boolean) =>
    member.role === "owner" ? (
      <Badge variant="outline" className="gap-1">
        <ShieldIcon className="size-3" />
        {t("team:roles.owner", { defaultValue: "Owner" })}
      </Badge>
    ) : showRoleSelect ? (
      <PickerPopover
        value={member.role}
        onChange={(value) => {
          if (value) handleChangeRole(member, value);
        }}
        ariaLabel={t(`team:roles.${member.role}`, {
          defaultValue: capitalize(member.role),
        })}
        className="h-8 w-28 sm:w-32"
        options={[
          {
            value: "viewer",
            label: t("team:roles.viewer", {
              defaultValue: "Viewer",
            }),
          },
          {
            value: "member",
            label: t("team:roles.member", {
              defaultValue: "Member",
            }),
          },
          {
            value: "admin",
            label: t("team:roles.admin", {
              defaultValue: "Admin",
            }),
          },
          // Owner is intentionally NOT offered here: ownership moves only
          // through the dedicated transfer-ownership flow in workspace
          // settings, and the server enforces the same rule
          // (see update-workspace-member-role.ts).
          ...customRoles.map((r) => ({
            value: r.role,
            label: r.name || capitalize(r.role),
          })),
        ]}
      />
    ) : (
      <Badge variant="secondary" className="capitalize">
        {t(`team:roles.${member.role}`, {
          defaultValue: capitalize(member.role),
        })}
      </Badge>
    );

  return (
    <>
      <Dialog
        open={historyOpen}
        onOpenChange={(open) => !open && setHistory(null)}
      >
        <DialogPopup closeLabel={t("common:actions.close")}>
          <DialogHeader>
            <DialogTitle>{t("settings:history.title")}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {history && historyOpen ? (
              <Suspense fallback={null}>
                <SettingsHistory
                  key={`${history.id}:${workspaceId}`}
                  target={{
                    kind: "entity",
                    type: "workspace_member",
                    id: history.id,
                    scope: { kind: "workspace", workspaceId },
                  }}
                />
              </Suspense>
            ) : null}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
      {canInvite && pendingInvitations.length > 0 ? <NoEmailNotice /> : null}
      <Table scrollLabel={t("team:members.pageTitle")}>
        <TableHeader>
          <TableRow>
            {/* The Name column takes the remaining width and its text truncates
                (cells pair `w-full` here with `max-w-0` below), so a long name or
                email never pushes Role, Joined and the actions off-screen. */}
            <TableHead className="w-full ps-6 text-foreground font-medium">
              {t("team:membersTable.columns.name", {
                defaultValue: "Member",
              })}
            </TableHead>
            {/* Below sm the Role column is hidden and the role control moves
                under the name, so the name keeps the row's width at 390 px. */}
            <TableHead className="max-sm:hidden text-foreground font-medium">
              {t("team:membersTable.columns.role", { defaultValue: "Role" })}
            </TableHead>
            {/* Below sm the Joined column is hidden and its value is shown
                under the email instead, so nothing is lost at 390 px. */}
            <TableHead className="max-sm:hidden text-foreground font-medium">
              {t("team:membersTable.columns.joined", {
                defaultValue: "Joined",
              })}
            </TableHead>
            <TableHead className="w-px pe-6">
              <span className="sr-only">
                {t("team:membersTable.columns.actions")}
              </span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell colSpan={4} className="bg-muted/30 font-semibold">
              {t("team:membersTable.membersCount", {
                count: sortedUsers.length,
              })}
            </TableCell>
          </TableRow>
          {sortedUsers.map((member) => {
            const isSelf = currentUser?.id === member.id;
            const showRoleSelect =
              canChangeRoles && !isSelf && member.role !== "owner";
            const tone = toneFor(member.email);
            return (
              <TableRow key={member.id}>
                <TableCell className="max-w-0 ps-6 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <Avatar className={cn("size-8 shrink-0", tone)}>
                      <AvatarImage
                        src={member.image ?? ""}
                        alt={member.name ?? ""}
                      />
                      <AvatarFallback className="bg-transparent text-[11px] font-medium">
                        {getInitials(member.name)}
                      </AvatarFallback>
                    </Avatar>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="truncate text-sm font-medium"
                          title={member.name ?? undefined}
                        >
                          {member.name}
                        </span>
                        {isSelf ? (
                          <span className="shrink-0 text-xs text-muted-foreground">
                            ({t("team:members.you", { defaultValue: "You" })})
                          </span>
                        ) : null}
                      </div>
                      <div
                        className="truncate text-xs text-muted-foreground"
                        title={member.email}
                      >
                        {member.email}
                      </div>
                      {member.joinedAt ? (
                        <div className="truncate text-xs text-muted-foreground tabular-nums sm:hidden">
                          {t("team:membersTable.joinedOn", {
                            defaultValue: "Joined {{date}}",
                            date: formatDateMedium(member.joinedAt),
                          })}
                        </div>
                      ) : null}
                      <div className="mt-1.5 sm:hidden">
                        {renderMemberRole(member, showRoleSelect)}
                      </div>
                    </div>
                  </div>
                </TableCell>
                <TableCell className="max-sm:hidden py-3">
                  {renderMemberRole(member, showRoleSelect)}
                </TableCell>
                <TableCell className="max-sm:hidden py-3 text-sm text-muted-foreground tabular-nums">
                  {member.joinedAt ? formatDateMedium(member.joinedAt) : "–"}
                </TableCell>
                <TableCell className="w-44 pe-6 py-3">
                  <div className="flex items-center justify-end">
                    {validHistoryId(member.workspaceMemberId) ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={t("settings:history.memberHistory", {
                          name: member.name || member.email,
                          number: sortedUsers.indexOf(member) + 1,
                        })}
                        onClick={() =>
                          setHistory({
                            id: member.workspaceMemberId,
                            targetUserId: member.id,
                          })
                        }
                      >
                        {t("settings:history.title")}
                      </Button>
                    ) : null}
                    {!isSelf && canRemove ? (
                      <Menu>
                        <MenuTrigger
                          render={
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-muted-foreground"
                              aria-label={t(
                                "team:membersTable.ariaRemoveMember",
                              )}
                            />
                          }
                        >
                          <EllipsisIcon className="size-4" />
                        </MenuTrigger>
                        <MenuPopup align="end">
                          <MenuItem onClick={() => setMemberToDelete(member)}>
                            <TrashIcon className="size-4" />
                            {t("team:membersTable.removeMember")}
                          </MenuItem>
                        </MenuPopup>
                      </Menu>
                    ) : (
                      <span className="size-8 shrink-0" aria-hidden="true" />
                    )}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}

          <TableRow>
            <TableCell colSpan={4} className="bg-muted/30 font-semibold">
              {t("team:membersTable.invitationsCount", {
                pending: activePendingCount,
                expired: expiredCount,
              })}
              <Tabs
                value={invitationFilter}
                onValueChange={setInvitationFilter}
                className="mt-2"
              >
                <TabsList aria-label={t("team:membersTable.invitationFilters")}>
                  <TabsTrigger value="all">
                    {t("team:membersTable.filterAll")}
                  </TabsTrigger>
                  <TabsTrigger value="pending">
                    {t("team:membersTable.filterPending")}
                  </TabsTrigger>
                  <TabsTrigger value="expired">
                    {t("team:membersTable.filterExpired")}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </TableCell>
          </TableRow>
          {visibleInvitations.map((invitation) => {
            // The native GET /{workspaceId}/invitations route now surfaces every
            // status="pending" row regardless of expiry (issue #160): an
            // expired-but-uncanceled invitation used to be visible only through
            // the organization() plugin's own unfiltered list route, and S10
            // removes that recovery path entirely. Badge it distinctly here so
            // an admin can tell "will expire" from "already expired" at a
            // glance -- the row itself was already reachable, this is purely
            // a display refinement now that it can actually appear.
            const isExpired = invitation.expiresAt
              ? new Date(invitation.expiresAt).getTime() < Date.now()
              : false;
            const invitationRole = (
              <Badge
                variant={isExpired ? "warning" : "outline"}
                className="capitalize"
              >
                {t(`team:roles.${invitation.role ?? ""}`, {
                  defaultValue: capitalize(invitation.role ?? ""),
                })}
              </Badge>
            );

            return (
              <TableRow key={`invite-${invitation.id}`}>
                <TableCell className="max-w-0 ps-6 py-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                      <MailIcon className="size-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="truncate text-sm font-medium"
                          title={invitation.email}
                        >
                          {invitation.email}
                        </span>
                        <Badge
                          variant={isExpired ? "warning" : "outline"}
                          className="shrink-0 font-mono uppercase tracking-wider"
                        >
                          {isExpired
                            ? t("team:invitations.expiredBadge", {
                                defaultValue: "expired",
                              })
                            : t("team:invitations.pendingBadge", {
                                defaultValue: "pending",
                              })}
                        </Badge>
                      </div>
                      <div className="truncate text-xs text-muted-foreground">
                        {invitation.expiresAt
                          ? t(
                              isExpired
                                ? "team:invitations.expiredOn"
                                : "team:invitations.expires",
                              {
                                defaultValue: isExpired
                                  ? "Expired {{date}}"
                                  : "Expires {{date}}",
                                date: formatDateMedium(invitation.expiresAt),
                              },
                            )
                          : "–"}
                      </div>
                      <div className="mt-1.5 sm:hidden">{invitationRole}</div>
                    </div>
                  </div>
                </TableCell>
                <TableCell className="max-sm:hidden py-3">
                  {invitationRole}
                </TableCell>
                <TableCell className="max-sm:hidden py-3 text-sm text-muted-foreground">
                  –
                </TableCell>
                <TableCell className="pe-6 py-3 text-right">
                  {canInvite ? (
                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-muted-foreground"
                            aria-label={t(
                              "team:membersTable.ariaInvitationActions",
                            )}
                          />
                        }
                      >
                        <EllipsisIcon className="size-4" />
                      </MenuTrigger>
                      <MenuPopup align="end">
                        {!isExpired ? (
                          <MenuItem
                            onClick={() => copyInvitationLink(invitation.id)}
                          >
                            <CopyIcon className="size-4" />
                            {t("team:invitations.copyLink")}
                          </MenuItem>
                        ) : null}
                        <MenuItem
                          onClick={() =>
                            void handleResendInvitation(invitation)
                          }
                          disabled={resendingId === invitation.id}
                        >
                          <RefreshCwIcon className="size-4" />
                          {t("team:membersTable.resendInvitation")}
                        </MenuItem>
                        <MenuItem
                          onClick={() =>
                            void handleCancelInvitation(invitation)
                          }
                          disabled={isCancelling}
                        >
                          <TrashIcon className="size-4" />
                          {t("team:membersTable.cancelInvitation")}
                        </MenuItem>
                      </MenuPopup>
                    </Menu>
                  ) : null}
                </TableCell>
              </TableRow>
            );
          })}

          {users.length === 0 && pendingInvitations.length === 0 ? (
            <TableRow>
              <TableCell colSpan={4} className="py-16 text-center">
                <div className="flex flex-col items-center gap-2 text-muted-foreground">
                  <p className="text-sm font-medium text-foreground">
                    {t("team:membersTable.emptyTitle")}
                  </p>
                  <p className="text-xs">
                    {t("team:membersTable.emptyDescription")}
                  </p>
                </div>
              </TableCell>
            </TableRow>
          ) : null}
        </TableBody>
      </Table>

      <output aria-live="polite" className="sr-only">
        {copiedFromMenu ? t("team:invitations.linkCopied") : ""}
      </output>

      <Dialog
        open={resentInvitation !== null}
        onOpenChange={(open) => {
          if (!open) setResentInvitation(null);
        }}
      >
        <DialogPopup
          className="w-full max-w-md"
          closeLabel={t("common:actions.close")}
        >
          <DialogHeader>
            <DialogTitle>
              {t("team:membersTable.resendDialogTitle")}
            </DialogTitle>
          </DialogHeader>
          {resentInvitation ? (
            <>
              <DialogPanel className="space-y-3">
                <InvitationResultCard
                  kind="staff"
                  invitationId={resentInvitation.id}
                  workspaceId={workspaceId}
                  email={resentInvitation.email}
                  delivered={resentInvitation.delivered}
                  expiresAt={resentInvitation.expiresAt}
                />
              </DialogPanel>
              <DialogFooter>
                <Button size="sm" onClick={() => setResentInvitation(null)}>
                  {t("team:inviteModal.done")}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogPopup>
      </Dialog>

      <AlertDialog
        open={!!memberToDelete}
        onOpenChange={(open) => !open && setMemberToDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("team:membersTable.removeDialogTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("team:membersTable.removeDialogDescription", {
                name: memberToDelete?.name || memberToDelete?.email || "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button variant="outline" size="sm" disabled={isDeleting} />
              }
            >
              {t("common:actions.cancel")}
            </AlertDialogClose>
            <AlertDialogClose
              render={
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={isDeleting}
                  onClick={handleDeleteMember}
                />
              }
            >
              <TrashIcon className="mr-2 size-4" />
              {t("team:membersTable.removeMember")}
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export default MembersTable;
