import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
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
  Input,
  Label,
  SegmentedOtpInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useDelayedPending,
} from "@taskdesk/ui";
import { Users } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { DateTimePicker } from "@/components/common/date-time-picker";
import { PickerPopover } from "@/components/common/picker-popover";
import {
  GOD_MODE_WIDE_PAGE_CLASS,
  GodModeIconTile,
} from "@/components/god-mode/god-mode-surface";
import PageTitle from "@/components/page-title";
import {
  createUserOperationProof,
  getCurrentFactorStatus,
  type InstanceUser,
  type StepUpMethod,
  sendUserOperationEmailOtp,
} from "@/fetchers/god-mode/instance-users";
import {
  useInstanceUser,
  useInstanceUserActions,
  useInstanceUsers,
} from "@/hooks/queries/god-mode/use-instance-users";
import { useIntentLifecycle } from "@/hooks/use-intent-lifecycle";
import { HttpError } from "@/lib/http-error";
import {
  type GodModeUserAction,
  type GodModeUsersSearch,
  godModeUserActionBinding,
  parseGodModeUsersSearch,
  routes,
} from "@/lib/routes";

export const Route = createFileRoute("/_layout/_authenticated/god-mode/users")({
  validateSearch: parseGodModeUsersSearch,
  component: InstanceUsersPage,
});

function InstanceUsersPage() {
  const { t } = useTranslation();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const queryClient = useQueryClient();
  const filters = useMemo(
    () => ({
      limit: "50",
      ...(search.q ? { q: search.q } : {}),
      ...(search.side ? { side: search.side } : {}),
      ...(search.active ? { active: search.active } : {}),
      ...(search.organisationId
        ? { organisationId: search.organisationId }
        : {}),
      ...(search.cursor ? { cursor: search.cursor } : {}),
    }),
    [
      search.active,
      search.cursor,
      search.organisationId,
      search.q,
      search.side,
    ],
  );
  const directory = useInstanceUsers(filters);
  const selected = useInstanceUser(search.user);
  const directoryPlaceholder = useDelayedPending(directory.isPending, {
    releaseNow:
      directory.isSuccess &&
      (directory.data.data.length === 0 ||
        Boolean(search.user && selected.isError)),
  });
  const actions = useInstanceUserActions();
  const action = search.action;
  const [reason, setReason] = useState("");
  const [expiresAt, setExpiresAt] = useState("");
  const [verificationNote, setVerificationNote] = useState("");
  const [method, setMethod] = useState<StepUpMethod>("password");
  const [secret, setSecret] = useState("");
  const [emailChallenge, setEmailChallenge] = useState<{
    challengeId: string;
    nonce: string;
  } | null>(null);
  const [sendingOtp, setSendingOtp] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingActionUrl, setPendingActionUrl] = useState<string | null>(null);
  const intent = godModeUserActionBinding(search.user, action);
  const actionLifecycle = useIntentLifecycle(intent, () => {
    setReason("");
    setExpiresAt("");
    setVerificationNote("");
    setSecret("");
    setEmailChallenge(null);
    setSendingOtp(false);
    setFormError(null);
  });
  const factor = useQuery({
    queryKey: ["god-mode", "step-up-factor"],
    queryFn: getCurrentFactorStatus,
    staleTime: 15_000,
  });

  useEffect(() => {
    if (factor.data) {
      setMethod(factor.data.availableMethods[0] ?? "password");
    }
  }, [factor.data]);

  const navigateSearch = (patch: Partial<GodModeUsersSearch>) => {
    void navigate({
      search: (current: GodModeUsersSearch) => ({ ...current, ...patch }),
      replace: true,
    });
  };
  const resetAction = () => {
    navigateSearch({ action: undefined });
    setReason("");
    setExpiresAt("");
    setVerificationNote("");
    setSecret("");
    setFormError(null);
  };

  async function runAction(
    user: InstanceUser,
    requestedAction: GodModeUserAction,
  ) {
    const binding = godModeUserActionBinding(user.id, requestedAction);
    if (intent !== binding) return;
    const generation = actionLifecycle.capture();
    const isCurrentOperation = () => actionLifecycle.isCurrent(generation);
    setFormError(null);
    try {
      if (requestedAction === "suspend") {
        const request = {
          ...(reason.trim() ? { reason: reason.trim() } : {}),
          ...(expiresAt
            ? { expiresAt: new Date(expiresAt).toISOString() }
            : {}),
        };
        const stepUpRequired = factor.data?.stepUpRequired !== false;
        const token =
          user.isInstanceAdmin && stepUpRequired
            ? await createUserOperationProof({
                operation: "instance_admin_suspend",
                userId: user.id,
                request,
                method,
                secret,
                emailChallenge,
              })
            : undefined;
        if (!isCurrentOperation()) return;
        await actions.suspend.mutateAsync({
          id: user.id,
          request,
          ...(token ? { token } : {}),
        });
      } else if (requestedAction === "unsuspend") {
        await actions.unsuspend.mutateAsync(user.id);
      } else if (requestedAction === "sign-out") {
        await actions.signOut.mutateAsync(user.id);
      } else if (requestedAction === "deactivate") {
        const result = await actions.deactivate.mutateAsync(user.id);
        if (!isCurrentOperation()) return;
        if (!("approveUrl" in result)) {
          throw new Error(t("instanceUsers:dynamic.approvalMissing"));
        }
        setPendingActionUrl(result.approveUrl);
        setNotice(t("instanceUsers:dynamic.deactivationRequested"));
        resetAction();
        return;
      } else if (requestedAction === "grant-admin") {
        const token =
          factor.data?.stepUpRequired !== false
            ? await createUserOperationProof({
                operation: "instance_admin_grant",
                userId: user.id,
                method,
                secret,
                emailChallenge,
              })
            : undefined;
        if (!isCurrentOperation()) return;
        await actions.grantAdmin.mutateAsync({ id: user.id, token });
      } else if (requestedAction === "reset-mfa") {
        const note = verificationNote.trim();
        const token =
          factor.data?.stepUpRequired !== false
            ? await createUserOperationProof({
                operation: "mfa_reset",
                userId: user.id,
                verificationNote: note,
                method,
                secret,
                emailChallenge,
              })
            : undefined;
        if (!isCurrentOperation()) return;
        await actions.resetMfa.mutateAsync({
          id: user.id,
          verificationNote: note,
          token,
        });
      } else if (requestedAction === "impersonate") {
        const note = reason.trim();
        const token =
          factor.data?.stepUpRequired !== false
            ? await createUserOperationProof({
                operation: "impersonation_start",
                userId: user.id,
                reason: note,
                method,
                secret,
                emailChallenge,
              })
            : undefined;
        if (!isCurrentOperation()) return;
        await actions.impersonate.mutateAsync({
          id: user.id,
          reason: note,
          token,
        });
        // The session cookie is now the target's: reload so every query and the banner
        // start from the impersonated identity.
        window.location.assign("/agent");
        return;
      } else {
        return;
      }
      if (!isCurrentOperation()) return;
      const noticeKey =
        requestedAction === "suspend"
          ? "suspended"
          : requestedAction === "unsuspend"
            ? "unsuspended"
            : requestedAction === "sign-out"
              ? "signedOut"
              : requestedAction === "grant-admin"
                ? "adminGranted"
                : "mfaReset";
      setNotice(t(`instanceUsers:dynamic.notices.${noticeKey}`));
      await queryClient.invalidateQueries({
        queryKey: ["god-mode", "instance-users"],
      });
      if (!isCurrentOperation()) return;
      resetAction();
    } catch (error) {
      if (!isCurrentOperation()) return;
      setSecret("");
      setEmailChallenge(null);
      const status = error instanceof HttpError ? error.status : undefined;
      setFormError(
        t(
          status === 409
            ? "instanceUsers:dynamic.errors.accountChanged"
            : status === 503
              ? "instanceUsers:dynamic.errors.notificationUnavailable"
              : "instanceUsers:dynamic.errors.actionFailed",
        ),
      );
      setSecret("");
    }
  }

  const isPending =
    actions.suspend.isPending ||
    actions.unsuspend.isPending ||
    actions.signOut.isPending ||
    actions.deactivate.isPending ||
    actions.grantAdmin.isPending ||
    actions.resetMfa.isPending ||
    actions.impersonate.isPending;

  return (
    <div className={GOD_MODE_WIDE_PAGE_CLASS}>
      <PageTitle title={t("instanceUsers:copy.d094be66b726")} />
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-xl/7 font-semibold tracking-tight">
            {t("instanceUsers:copy.d094be66b726")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("instanceUsers:copy.211715f3fe3d")}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            render={<Link to={routes.pendingActions.path as never} />}
          >
            {t("instanceUsers:copy.8008829bb5ed")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void directory.refetch()}
            disabled={directory.isFetching}
          >
            {t("instanceUsers:copy.56e3badc4e6c")}
          </Button>
        </div>
      </header>

      {notice && (
        <p className="text-sm text-foreground" role="status">
          {notice}{" "}
          {pendingActionUrl && (
            <Link className="underline" to={pendingActionUrl as never}>
              {t("instanceUsers:copy.ad11be6e92db")}
            </Link>
          )}
        </p>
      )}

      <section
        aria-label={t("instanceUsers:copy.4f6c2db66053")}
        className="flex flex-wrap gap-3"
      >
        <Input
          aria-label={t("instanceUsers:copy.1bd6226dd199")}
          className="w-full sm:max-w-sm"
          value={search.q ?? ""}
          placeholder={t("instanceUsers:copy.5d12419516ef")}
          onChange={(event) =>
            navigateSearch({ q: event.target.value, cursor: undefined })
          }
        />
        <PickerPopover
          value={search.side ?? "all"}
          ariaLabel={t("instanceUsers:copy.4dc97a606e2f")}
          className="w-44"
          options={[
            { value: "all", label: t("instanceUsers:copy.ec137488beec") },
            { value: "staff", label: t("instanceUsers:copy.a4730a22cf49") },
            { value: "customer", label: t("instanceUsers:copy.0e85749a6f40") },
          ]}
          onChange={(value) =>
            navigateSearch({
              side:
                value === "staff" || value === "customer" ? value : undefined,
              cursor: undefined,
            })
          }
        />
        <PickerPopover
          value={search.active ?? "all"}
          ariaLabel={t("instanceUsers:copy.dd5947e50ac8")}
          className="w-44"
          options={[
            { value: "all", label: t("instanceUsers:copy.6405179d241b") },
            { value: "true", label: t("instanceUsers:copy.274e10cde2d6") },
            { value: "false", label: t("instanceUsers:copy.c51407d28beb") },
          ]}
          onChange={(value) =>
            navigateSearch({
              active: value === "true" || value === "false" ? value : undefined,
              cursor: undefined,
            })
          }
        />
        <Input
          aria-label={t("instanceUsers:copy.b745c3cd8743")}
          className="w-full sm:max-w-64"
          value={search.organisationId ?? ""}
          placeholder={t("instanceUsers:copy.5f2c539d453e")}
          onChange={(event) =>
            navigateSearch({
              organisationId: event.target.value || undefined,
              cursor: undefined,
            })
          }
        />
      </section>

      {search.user && selected.isError ? (
        <UserDetails
          user={selected.data}
          isLoading={selected.isPending}
          isError={selected.isError}
          onClose={() => navigateSearch({ user: undefined })}
          onAction={(nextAction) =>
            navigateSearch({ action: nextAction ?? undefined })
          }
        />
      ) : null}
      {!directory.isError &&
      (directory.isPending || (directoryPlaceholder && directory.data)) ? (
        <div
          role="status"
          style={{ visibility: directoryPlaceholder ? "visible" : "hidden" }}
          aria-label={t("instanceUsers:copy.352046dda7cf")}
          className="space-y-3"
        >
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : directory.isError ? (
        <Alert variant="error" role="alert">
          <AlertTitle>{t("instanceUsers:copy.a93b05eaba35")}</AlertTitle>
          <AlertDescription>
            <p>{t("instanceUsers:copy.5de26f1895d9")}</p>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void directory.refetch()}
            >
              {t("instanceUsers:copy.9f5cd8a2e880")}
            </Button>
          </AlertDescription>
        </Alert>
      ) : directory.data.data.length === 0 ? (
        <Card>
          <CardContent className="py-10 text-center">
            <h2 className="font-medium">
              {t("instanceUsers:copy.612eb3c64c41")}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t("instanceUsers:copy.82457330d2e6")}
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(20rem,28rem)]">
          <Card className="min-w-0 overflow-hidden">
            <CardContent className="p-2 sm:p-3">
              <Table
                scrollLabel={t("instanceUsers:copy.d094be66b726")}
                className="tabular-nums sm:min-w-[44rem] sm:table-fixed"
              >
                <TableHeader>
                  <TableRow>
                    <TableHead className="sm:w-[44%]">
                      {t("instanceUsers:copy.9f8a2389a20c")}
                    </TableHead>
                    <TableHead className="max-sm:hidden sm:w-24">
                      {t("instanceUsers:copy.3deb74565196")}
                    </TableHead>
                    <TableHead className="max-sm:hidden sm:w-[22%]">
                      {t("instanceUsers:copy.6e99c1d3b150")}
                    </TableHead>
                    <TableHead className="sm:w-40">
                      {t("instanceUsers:copy.bae7d5be7082")}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {directory.data.data.map((user) => (
                    <TableRow
                      key={user.id}
                      data-state={
                        search.user === user.id ? "selected" : undefined
                      }
                    >
                      <TableCell className="whitespace-normal">
                        <Link
                          className="block min-w-0 max-w-full rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          to={Route.fullPath}
                          search={(current: GodModeUsersSearch) => {
                            const { action: _action, ...rest } = current;
                            return { ...rest, user: user.id };
                          }}
                        >
                          <span
                            className="block break-words font-medium sm:truncate"
                            title={user.name}
                          >
                            {user.name}
                          </span>
                          <span
                            className="block break-all text-xs text-muted-foreground sm:truncate"
                            title={user.email}
                          >
                            {user.email}
                          </span>
                        </Link>
                        {/* Below sm the Type and Organisation columns are
                            hidden (no horizontal table scroll at 320-375 px,
                            accessibility.md "Zoom and reflow"); keep their
                            content here so nothing is lost. */}
                        <span className="mt-0.5 block break-words text-xs text-muted-foreground sm:hidden">
                          {user.person?.side
                            ? t(
                                `instanceUsers:dynamic.side.${user.person.side}`,
                              )
                            : t("instanceUsers:dynamic.unlinked")}
                          {" · "}
                          {user.person?.organisationName ?? "—"}
                        </span>
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        {user.person?.side
                          ? t(`instanceUsers:dynamic.side.${user.person.side}`)
                          : t("instanceUsers:dynamic.unlinked")}
                      </TableCell>
                      <TableCell
                        className="max-sm:hidden sm:truncate"
                        title={user.person?.organisationName ?? undefined}
                      >
                        {user.person?.organisationName ?? "—"}
                      </TableCell>
                      <TableCell className="whitespace-normal">
                        <div className="flex flex-wrap gap-1">
                          {user.isInstanceAdmin && (
                            <Badge>
                              {t("instanceUsers:copy.1eda23758be9")}
                            </Badge>
                          )}
                          {user.isSuspended && (
                            <Badge variant="warning">
                              {t("instanceUsers:copy.794696a72066")}
                            </Badge>
                          )}
                          {user.person && !user.person.active && (
                            <Badge variant="outline">
                              {t("instanceUsers:copy.09af574c7f20")}
                            </Badge>
                          )}
                          {!user.isSuspended &&
                            (!user.person || user.person.active) && (
                              <Badge variant="success">
                                {t("instanceUsers:dynamic.personActive")}
                              </Badge>
                            )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <div className="flex items-center justify-between border-t border-border px-3 py-3 text-sm sm:px-2">
                <span className="text-xs text-muted-foreground">
                  {t("instanceUsers:dynamic.usersOnPage", {
                    count: directory.data.data.length,
                  })}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    !directory.data.page.hasMore || directory.isFetching
                  }
                  onClick={() =>
                    navigateSearch({
                      cursor: directory.data.page.nextCursor ?? undefined,
                    })
                  }
                >
                  {t("instanceUsers:copy.4bfc194b68a3")}
                </Button>
              </div>
            </CardContent>
          </Card>

          {search.user && !selected.isError && (
            <UserDetails
              user={selected.data}
              isLoading={selected.isPending}
              isError={selected.isError}
              onClose={() => navigateSearch({ user: undefined })}
              onAction={(nextAction) =>
                navigateSearch({ action: nextAction ?? undefined })
              }
            />
          )}
        </div>
      )}

      {action && selected.data && (
        <UserActionDialog
          action={action}
          user={selected.data}
          open
          pending={isPending}
          formError={formError}
          reason={reason}
          expiresAt={expiresAt}
          verificationNote={verificationNote}
          method={method}
          secret={secret}
          emailChallenge={emailChallenge}
          sendingOtp={sendingOtp}
          factor={factor.data}
          onReason={(value) => {
            setReason(value);
            setEmailChallenge(null);
          }}
          onExpiresAt={(value) => {
            setExpiresAt(value);
            setEmailChallenge(null);
          }}
          onVerificationNote={(value) => {
            setVerificationNote(value);
            setEmailChallenge(null);
          }}
          onMethod={(value) => {
            setMethod(value);
            setSecret("");
            setEmailChallenge(null);
          }}
          onSecret={setSecret}
          onSendEmailOtp={async () => {
            const target = selected.data;
            if (!target || sendingOtp) return;
            const capturedOperation = actionLifecycle.capture();
            setSendingOtp(true);
            setFormError(null);
            try {
              const request =
                action === "suspend"
                  ? {
                      ...(reason.trim() ? { reason: reason.trim() } : {}),
                      ...(expiresAt
                        ? { expiresAt: new Date(expiresAt).toISOString() }
                        : {}),
                    }
                  : undefined;
              const bindingInput =
                action === "grant-admin"
                  ? {
                      operation: "instance_admin_grant" as const,
                      userId: target.id,
                    }
                  : action === "suspend"
                    ? {
                        operation: "instance_admin_suspend" as const,
                        userId: target.id,
                        request,
                      }
                    : action === "reset-mfa"
                      ? {
                          operation: "mfa_reset" as const,
                          userId: target.id,
                          verificationNote: verificationNote.trim(),
                        }
                      : action === "impersonate"
                        ? {
                            operation: "impersonation_start" as const,
                            userId: target.id,
                            reason: reason.trim(),
                          }
                        : null;
              if (!bindingInput) return;
              const issued = await sendUserOperationEmailOtp(bindingInput);
              if (!actionLifecycle.isCurrent(capturedOperation)) return;
              setEmailChallenge({
                challengeId: issued.challengeId,
                nonce: issued.nonce,
              });
              setSecret("");
            } catch {
              if (!actionLifecycle.isCurrent(capturedOperation)) return;
              setEmailChallenge(null);
              setFormError(t("instanceUsers:dynamic.errors.actionFailed"));
            } finally {
              if (actionLifecycle.isCurrent(capturedOperation))
                setSendingOtp(false);
            }
          }}
          onCancel={resetAction}
          onSubmit={() => void runAction(selected.data as InstanceUser, action)}
        />
      )}
    </div>
  );
}

function UserDetails({
  user,
  isLoading,
  isError,
  onClose,
  onAction,
}: {
  user: InstanceUser | undefined;
  isLoading: boolean;
  isError: boolean;
  onClose: () => void;
  onAction: (action: GodModeUserAction | null) => void;
}) {
  const { t } = useTranslation();
  const placeholderVisible = useDelayedPending(isLoading);
  if (!isError && (isLoading || (placeholderVisible && user)))
    return (
      <Card
        style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
        role="status"
        aria-label={t("instanceUsers:copy.4135684d2d0a")}
      >
        <CardContent className="space-y-3 p-5">
          <Skeleton className="h-6 w-2/3" />
          <Skeleton className="h-4 w-full" />
        </CardContent>
      </Card>
    );
  if (isError || !user)
    return (
      <Alert variant="error" role="alert">
        <AlertTitle>{t("instanceUsers:copy.2dc7a078a492")}</AlertTitle>
        <AlertDescription>
          {t("instanceUsers:copy.db0e0e9d496c")}
        </AlertDescription>
      </Alert>
    );
  const eligibleForAdmin =
    user.person?.side === "staff" &&
    user.person.active &&
    !user.person.isPlaceholder &&
    !user.isSuspended &&
    !user.isInstanceAdmin;
  // GM-10 plus the staff-only reading of GM-7: the server enforces the same rules.
  const eligibleForImpersonation = eligibleForAdmin;
  return (
    <Card className="h-fit" data-testid="instance-user-details">
      <CardContent className="space-y-4 p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <GodModeIconTile icon={Users} tone="info" />
            <div className="min-w-0">
              <h2 className="break-words text-base/6 font-semibold tracking-tight">
                {user.name}
              </h2>
              <p className="break-all text-xs/4.5 text-muted-foreground">
                {user.email}
              </p>
            </div>
          </div>
          <Button size="sm" variant="ghost" onClick={onClose}>
            {t("instanceUsers:copy.bbfa773e5a63")}
          </Button>
        </div>
        <Separator />
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-sm">
          <dt className="text-muted-foreground">
            {t("instanceUsers:copy.85dfa32c97d8")}
          </dt>
          <dd>
            {user.person?.side
              ? t(`instanceUsers:dynamic.side.${user.person.side}`)
              : t("instanceUsers:dynamic.unlinked")}
          </dd>
          <dt className="text-muted-foreground">
            {t("instanceUsers:copy.6e99c1d3b150")}
          </dt>
          <dd>{user.person?.organisationName ?? "—"}</dd>
          <dt className="text-muted-foreground">
            {t("instanceUsers:copy.886f2447688e")}
          </dt>
          <dd>
            {user.person
              ? t(
                  user.person.active
                    ? "instanceUsers:dynamic.personActive"
                    : "instanceUsers:dynamic.personInactive",
                )
              : t("instanceUsers:dynamic.noLinkedPerson")}
          </dd>
          <dt className="text-muted-foreground">
            {t("instanceUsers:copy.fae11b81f599")}
          </dt>
          <dd>
            {t(
              user.twoFactorEnabled
                ? "instanceUsers:dynamic.enabled"
                : "instanceUsers:dynamic.notEnabled",
            )}
          </dd>
          <dt className="text-muted-foreground">
            {t("instanceUsers:copy.accf40c89baa")}
          </dt>
          <dd>
            {new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(
              new Date(user.createdAt),
            )}
          </dd>
        </dl>
        <Separator />
        <div className="grid gap-2">
          {user.isSuspended ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => onAction("suspend")}
            >
              {t("instanceUsers:copy.1e1ba090dab9")}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              onClick={() => onAction("suspend")}
            >
              {t("instanceUsers:copy.6361cbb3f6ca")}
            </Button>
          )}
          {user.isSuspended && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => onAction("unsuspend")}
            >
              {t("instanceUsers:copy.c4d18ce42e74")}
            </Button>
          )}
          {user.person?.active && (
            <Button
              size="sm"
              variant="destructive"
              onClick={() => onAction("deactivate")}
            >
              {t("instanceUsers:copy.eb3c0567a3f7")}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => onAction("sign-out")}
          >
            {t("instanceUsers:copy.f70b8a00f6fb")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!user.twoFactorEnabled}
            onClick={() => onAction("reset-mfa")}
          >
            {t("instanceUsers:copy.0c1fff37e9d6")}
          </Button>
          {!user.isInstanceAdmin && (
            <Button
              size="sm"
              variant="outline"
              disabled={!eligibleForImpersonation}
              onClick={() => onAction("impersonate")}
            >
              {t("instanceUsers:dynamic.actions.impersonate")}
            </Button>
          )}
          {!user.isInstanceAdmin && (
            <Button
              size="sm"
              disabled={!eligibleForAdmin}
              onClick={() => onAction("grant-admin")}
            >
              {t("instanceUsers:copy.d6ac6adb7aa6")}
            </Button>
          )}
          {!eligibleForAdmin && !user.isInstanceAdmin && (
            <p className="text-xs text-muted-foreground">
              {t("instanceUsers:copy.9b3e95464b4a")}
            </p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function UserActionDialog({
  action,
  user,
  open,
  pending,
  formError,
  reason,
  expiresAt,
  verificationNote,
  method,
  secret,
  emailChallenge,
  sendingOtp,
  factor,
  onReason,
  onExpiresAt,
  onVerificationNote,
  onMethod,
  onSecret,
  onSendEmailOtp,
  onCancel,
  onSubmit,
}: {
  action: GodModeUserAction;
  user: InstanceUser;
  open: boolean;
  pending: boolean;
  formError: string | null;
  reason: string;
  expiresAt: string;
  verificationNote: string;
  method: StepUpMethod;
  secret: string;
  emailChallenge: { challengeId: string; nonce: string } | null;
  sendingOtp: boolean;
  factor:
    | {
        enabled: boolean;
        required: boolean;
        stepUpRequired?: boolean;
        availableMethods: StepUpMethod[];
      }
    | undefined;
  onReason: (value: string) => void;
  onExpiresAt: (value: string) => void;
  onVerificationNote: (value: string) => void;
  onMethod: (value: StepUpMethod) => void;
  onSecret: (value: string) => void;
  onSendEmailOtp: () => void;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const isStepUp =
    factor?.stepUpRequired !== false &&
    (action === "grant-admin" ||
      action === "reset-mfa" ||
      action === "impersonate" ||
      (action === "suspend" && user.isInstanceAdmin));
  const factorBlocked =
    isStepUp &&
    (!factor ||
      factor.availableMethods.length === 0 ||
      !factor.availableMethods.includes(method));
  const canSubmit =
    !pending &&
    (!isStepUp ||
      (!factorBlocked &&
        (method !== "email_otp" || emailChallenge !== null) &&
        (method === "sso_prompt_login" || secret.length > 0))) &&
    (action !== "reset-mfa" || verificationNote.trim().length >= 12) &&
    (action !== "suspend" || Array.from(reason).length <= 500) &&
    (action !== "impersonate" ||
      (reason.trim().length >= 12 && Array.from(reason).length <= 500));
  const titles: Record<GodModeUserAction, string> = {
    suspend: t("instanceUsers:dynamic.actions.suspend"),
    unsuspend: t("instanceUsers:dynamic.actions.unsuspend"),
    "grant-admin": t("instanceUsers:dynamic.actions.grantAdmin"),
    "reset-mfa": t("instanceUsers:dynamic.actions.resetMfa"),
    "sign-out": t("instanceUsers:dynamic.actions.signOut"),
    deactivate: t("instanceUsers:dynamic.actions.deactivate"),
    impersonate: t("instanceUsers:dynamic.actions.impersonate"),
  };
  return (
    <Dialog open={open} onOpenChange={(value) => !value && onCancel()}>
      <DialogContent className="sm:max-w-lg" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{titles[action]}</DialogTitle>
          <DialogDescription>
            {user.name} · {user.email}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-6 pb-2">
          {action === "suspend" && (
            <>
              <div className="space-y-2">
                <Label htmlFor="suspension-reason">
                  {t("instanceUsers:copy.f6826f8fc9b4")}
                </Label>
                <Input
                  id="suspension-reason"
                  value={reason}
                  onChange={(event) => onReason(event.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="suspension-expiry">
                  {t("instanceUsers:copy.728bac665663")}
                </Label>
                <DateTimePicker
                  key={user.id}
                  id="suspension-expiry"
                  label={t("instanceUsers:copy.728bac665663")}
                  value={expiresAt || null}
                  onChange={(value) => onExpiresAt(value ?? "")}
                />
                <p className="text-xs text-muted-foreground">
                  {t("instanceUsers:copy.5f1d7b5a1d87")}
                </p>
              </div>
            </>
          )}
          {action === "impersonate" && (
            <div className="space-y-2">
              <p className="text-sm">
                {t("instanceUsers:dynamic.impersonation.explainer")}
              </p>
              <Label htmlFor="impersonation-reason">
                {t("instanceUsers:dynamic.impersonation.reasonLabel")}
              </Label>
              <Input
                id="impersonation-reason"
                minLength={12}
                maxLength={500}
                value={reason}
                onChange={(event) => onReason(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                {t("instanceUsers:dynamic.impersonation.reasonHelp")}
              </p>
            </div>
          )}
          {action === "unsuspend" && (
            <p className="text-sm">{t("instanceUsers:copy.711c48ecc613")}</p>
          )}
          {action === "sign-out" && (
            <p className="text-sm">{t("instanceUsers:copy.7648a80e2e1a")}</p>
          )}
          {action === "deactivate" && (
            <p className="text-sm">{t("instanceUsers:copy.83cee4a5b3db")}</p>
          )}
          {action === "grant-admin" && (
            <p className="text-sm">{t("instanceUsers:copy.d20b1e22f25a")}</p>
          )}
          {action === "reset-mfa" && (
            <div className="space-y-2">
              <Label htmlFor="mfa-verification-note">
                {t("instanceUsers:copy.e45a0de86960")}
              </Label>
              <Input
                id="mfa-verification-note"
                minLength={12}
                maxLength={1000}
                value={verificationNote}
                onChange={(event) => onVerificationNote(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                {t("instanceUsers:copy.18422bfc5104")}
              </p>
            </div>
          )}
          {isStepUp && factor && !factorBlocked ? (
            <>
              <div className="space-y-2">
                <Label htmlFor="step-up-method">
                  {t("instanceUsers:copy.fc7481906e3b")}
                </Label>
                <Select
                  items={factor.availableMethods.map((availableMethod) => ({
                    value: availableMethod,
                    label:
                      availableMethod === "password"
                        ? t("instanceUsers:copy.19dff4dad0a7")
                        : availableMethod === "totp"
                          ? t("instanceUsers:copy.2908b4e9c428")
                          : availableMethod === "backup_code"
                            ? t("instanceUsers:copy.2a8367498e23")
                            : availableMethod === "email_otp"
                              ? t("identityConnections:stepUp.emailOtp")
                              : t("identityConnections:stepUp.ssoPromptLogin"),
                  }))}
                  value={method}
                  onValueChange={(value) => {
                    if (factor.availableMethods.includes(value as StepUpMethod))
                      onMethod(value as StepUpMethod);
                  }}
                >
                  <SelectTrigger id="step-up-method">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {factor.availableMethods.map((availableMethod) => (
                      <SelectItem key={availableMethod} value={availableMethod}>
                        {availableMethod === "password"
                          ? t("instanceUsers:copy.19dff4dad0a7")
                          : availableMethod === "totp"
                            ? t("instanceUsers:copy.2908b4e9c428")
                            : availableMethod === "backup_code"
                              ? t("instanceUsers:copy.2a8367498e23")
                              : availableMethod === "email_otp"
                                ? t("identityConnections:stepUp.emailOtp")
                                : t(
                                    "identityConnections:stepUp.ssoPromptLogin",
                                  )}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {method === "sso_prompt_login" ? (
                <p className="text-sm text-muted-foreground">
                  {t("identityConnections:stepUp.ssoPromptLoginDescription")}
                </p>
              ) : (
                <div className="space-y-2">
                  {method === "email_otp" ? (
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={
                          sendingOtp ||
                          pending ||
                          (action === "reset-mfa" &&
                            verificationNote.trim().length < 12) ||
                          (action === "impersonate" &&
                            (reason.trim().length < 12 ||
                              Array.from(reason).length > 500))
                        }
                        onClick={onSendEmailOtp}
                      >
                        {t("identityConnections:stepUp.sendCode")}
                      </Button>
                      {emailChallenge ? (
                        <span
                          className="text-xs text-muted-foreground"
                          role="status"
                        >
                          {t("identityConnections:stepUp.emailOtpSent")}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                  <Label htmlFor="step-up-code">
                    {method === "password"
                      ? t("instanceUsers:copy.19dff4dad0a7")
                      : method === "totp"
                        ? t("instanceUsers:dynamic.authenticatorCode")
                        : method === "email_otp"
                          ? t("identityConnections:stepUp.emailOtp")
                          : t("instanceUsers:dynamic.backupCode")}
                  </Label>
                  {method === "email_otp" ? (
                    <SegmentedOtpInput
                      id="step-up-code"
                      onChange={onSecret}
                      value={secret}
                    />
                  ) : (
                    <Input
                      id="step-up-code"
                      autoComplete={
                        method === "password"
                          ? "current-password"
                          : "one-time-code"
                      }
                      inputMode={method === "totp" ? "numeric" : undefined}
                      type={method === "password" ? "password" : "text"}
                      value={secret}
                      onChange={(event) => onSecret(event.target.value)}
                    />
                  )}
                </div>
              )}
            </>
          ) : isStepUp ? (
            <Alert variant="error">
              <AlertTitle>{t("instanceUsers:copy.02c7fa45ff1a")}</AlertTitle>
              <AlertDescription>
                {t("instanceUsers:copy.d5d49ba4b1bf")}
              </AlertDescription>
            </Alert>
          ) : null}
          {formError && (
            <Alert variant="error" role="alert">
              <AlertTitle>{t("instanceUsers:copy.f169620795e0")}</AlertTitle>
              <AlertDescription>{formError}</AlertDescription>
            </Alert>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={onCancel}>
            {t("instanceUsers:copy.77dfd2135f4d")}
          </Button>
          <Button
            variant={
              action === "suspend" || action === "sign-out"
                ? "destructive"
                : "default"
            }
            disabled={!canSubmit}
            onClick={onSubmit}
          >
            {pending
              ? t("instanceUsers:dynamic.working")
              : action === "sign-out"
                ? t("instanceUsers:dynamic.signOutSessions")
                : titles[action]}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
