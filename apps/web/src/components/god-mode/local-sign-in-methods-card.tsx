import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  SaveButton,
  Skeleton,
  Switch,
  useDelayedPending,
} from "@taskdesk/ui";
import { KeyRound, Mail, ShieldCheck, UserPlus } from "lucide-react";
import { lazy, Suspense, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { GodModeIconTile } from "@/components/god-mode/god-mode-surface";
import { identityAdminFailureKind } from "@/fetchers/god-mode/identity-admin-error";
import {
  type LocalAuthConfiguration,
  type LocalAuthMethodSet,
  type LocalAuthMethods,
  type LocalAuthMethodsByPortal,
  updateLocalAuthMethods,
} from "@/fetchers/god-mode/local-auth-methods";
import {
  localAuthMethodsKey,
  useLocalAuthMethods,
} from "@/hooks/queries/god-mode/use-local-auth-methods";
import { useStepUpAction } from "@/hooks/use-step-up-action";
import { routes } from "@/lib/routes";
import { toast } from "@/lib/toast";
import { auditEntity } from "@/query-client/audit-invalidation";
import { FailureAlert, StepUpFields } from "./step-up-fields";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

type Audience = keyof LocalAuthMethodsByPortal;
type Method = keyof LocalAuthMethodSet;

const METHODS: readonly Method[] = ["password", "magicLink", "emailOtp"];
const AUDIENCES: readonly Audience[] = ["agent", "customer"];

function sameMethods(a: LocalAuthConfiguration, b: LocalAuthConfiguration) {
  return (
    a.staffSelfRegistrationEnabled === b.staffSelfRegistrationEnabled &&
    AUDIENCES.every((audience) =>
      METHODS.every((method) => a[audience][method] === b[audience][method]),
    )
  );
}

function requestOf(data: LocalAuthMethods): LocalAuthConfiguration {
  // The environment keeps email-code sign-in off on both hosts; the server refuses to store it
  // as on, so it is shown and sent as off whatever an older stored row says.
  const emailOtpOff = data.emailOtpDisabledByEnvironment;
  return {
    staffSelfRegistrationEnabled: data.staffSelfRegistrationEnabled,
    // Staff password is the break-glass sign-in and is always sent as on (R5).
    agent: {
      ...data.agent,
      password: true,
      emailOtp: emailOtpOff ? false : data.agent.emailOtp,
    },
    customer: {
      ...data.customer,
      emailOtp: emailOtpOff ? false : data.customer.emailOtp,
    },
  };
}

/**
 * S6: the local (non-identity-provider) sign-in methods for the staff and customer portals. Staff
 * password is locked on. Saving is elevated: the proof is bound to the exact six switches.
 */
export function LocalSignInMethodsCard() {
  const { t } = useTranslation("identityConnections");
  const query = useLocalAuthMethods();
  const [draft, setDraft] = useState<LocalAuthConfiguration | null>(null);
  const [confirming, setConfirming] = useState(false);

  const placeholderVisible = useDelayedPending(query.isPending);
  if (!query.isError && (query.isPending || (placeholderVisible && query.data)))
    return (
      <Card>
        <CardHeader>
          <CardTitle render={(props) => <h2 {...props} />}>
            {t("signInMethods.title")}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
            aria-label={t("signInMethods.loading")}
            className="space-y-3"
            role="status"
          >
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </div>
        </CardContent>
      </Card>
    );

  if (query.isError) {
    const denied = identityAdminFailureKind(query.error) === "denied";
    return (
      <Card>
        <CardHeader>
          <CardTitle render={(props) => <h2 {...props} />}>
            {t("signInMethods.title")}
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Alert variant="error">
            <AlertTitle>{t("signInMethods.unavailable")}</AlertTitle>
            <AlertDescription>
              <p>
                {denied ? t("errors.denied") : t("signInMethods.loadFailed")}
              </p>
              {denied ? null : (
                <Button
                  onClick={() => void query.refetch()}
                  type="button"
                  variant="outline"
                >
                  {t("common.retry")}
                </Button>
              )}
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    );
  }

  const saved = requestOf(query.data);
  const current = draft ?? saved;
  const dirty = !sameMethods(current, saved);
  const emailMethodsOn = AUDIENCES.some(
    (audience) => current[audience].magicLink || current[audience].emailOtp,
  );
  const customerNone = METHODS.every((method) => !current.customer[method]);

  const toggle = (audience: Audience, method: Method, value: boolean) =>
    setDraft({
      ...current,
      [audience]: { ...current[audience], [method]: value },
    });

  return (
    <Card>
      <CardHeader>
        <CardTitle render={(props) => <h2 {...props} />}>
          {t("signInMethods.title")}
        </CardTitle>
        <CardDescription>{t("signInMethods.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div
          aria-hidden="true"
          className="hidden grid-cols-[minmax(0,1fr)_6rem_6rem] gap-4 border-b pb-2 text-xs font-medium text-muted-foreground sm:grid"
        >
          <span>{t("signInMethods.method")}</span>
          <span className="text-center">{t("signInMethods.staff")}</span>
          <span className="text-center">{t("signInMethods.customers")}</span>
        </div>
        <ul className="divide-y">
          {METHODS.map((method) => (
            <MethodRow
              current={current}
              emailOtpLocked={query.data.emailOtpDisabledByEnvironment}
              key={method}
              method={method}
              onToggle={toggle}
            />
          ))}
        </ul>
        <p className="text-sm text-muted-foreground">
          {t("signInMethods.staffPasswordLocked")}
        </p>
        {query.data.emailOtpDisabledByEnvironment ? (
          <Alert variant="info">
            <AlertDescription>
              {t("signInMethods.emailOtpEnvironmentDisabled")}
            </AlertDescription>
          </Alert>
        ) : null}
        {query.data.emailProviderEnabled ? (
          <p className="text-sm text-muted-foreground">
            {t("signInMethods.emailProviderNotice")}
          </p>
        ) : (
          <Alert variant={emailMethodsOn ? "warning" : "info"}>
            <AlertTitle>
              {t("signInMethods.emailProviderMissingTitle")}
            </AlertTitle>
            <AlertDescription>
              <p>{t("signInMethods.emailProviderMissing")}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  render={<Link to={routes.notificationProvider.path} />}
                  size="sm"
                  variant="outline"
                >
                  {t("signInMethods.emailProviderLink")}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        )}
        {customerNone ? (
          <p className="text-sm text-muted-foreground">
            {t("signInMethods.customersNone")}
          </p>
        ) : null}
      </CardContent>
      <CardContent className="space-y-4">
        <div className="flex items-start justify-between gap-4 border-t border-border pt-4">
          <div className="flex min-w-0 items-start gap-3">
            <GodModeIconTile icon={UserPlus} tone="warning" />
            <div className="min-w-0">
              <p className="text-sm/5 font-medium">
                {t("signInMethods.staffRegistration")}
              </p>
              <p className="mt-0.5 text-xs/4.5 text-muted-foreground">
                {t("signInMethods.staffRegistrationDescription")}
              </p>
            </div>
          </div>
          <Switch
            aria-label={t("signInMethods.staffRegistration")}
            checked={current.staffSelfRegistrationEnabled}
            disabled={query.data.staffRegistrationDisabledByEnvironment}
            onCheckedChange={(checked) =>
              setDraft({ ...current, staffSelfRegistrationEnabled: checked })
            }
          />
        </div>
        <p className="text-xs/4.5 text-muted-foreground">
          {t("signInMethods.customerInvitationOnly")}
        </p>
        {query.data.staffRegistrationDisabledByEnvironment && (
          <p className="text-xs/4.5 text-muted-foreground">
            {t("signInMethods.registrationEnvironmentDisabled")}
          </p>
        )}
      </CardContent>
      <CardContent className="space-y-4">
        <Suspense fallback={null}>
          <SettingsHistory
            target={{
              kind: "entity",
              type: "instance_auth_methods",
              id: "auth.local-methods",
              scope: { kind: "instance" },
            }}
          />
          <SettingsHistory
            target={{
              kind: "entity",
              type: "staff_self_registration",
              id: "staff_self_registration_enabled",
              scope: { kind: "instance" },
            }}
          />
        </Suspense>
      </CardContent>
      <CardFooter className="flex-col-reverse items-stretch gap-2 sm:flex-row sm:items-center sm:justify-end">
        <Button
          disabled={!dirty}
          onClick={() => setDraft(null)}
          type="button"
          variant="outline"
        >
          {t("signInMethods.reset")}
        </Button>
        <Button
          disabled={!dirty}
          onClick={() => setConfirming(true)}
          type="button"
        >
          {t("signInMethods.save")}
        </Button>
      </CardFooter>
      {confirming ? (
        <SaveDialog
          onClose={() => setConfirming(false)}
          onReload={() => {
            setConfirming(false);
            setDraft(null);
            void query.refetch();
          }}
          onSaved={() => {
            setConfirming(false);
            setDraft(null);
          }}
          request={current}
          revision={query.data.revision}
          saved={saved}
        />
      ) : null}
    </Card>
  );
}

function MethodRow({
  method,
  current,
  emailOtpLocked,
  onToggle,
}: {
  method: Method;
  current: LocalAuthMethodsByPortal;
  emailOtpLocked: boolean;
  onToggle: (audience: Audience, method: Method, value: boolean) => void;
}) {
  const { t } = useTranslation("identityConnections");
  const id = useId();
  const icon =
    method === "password"
      ? KeyRound
      : method === "magicLink"
        ? Mail
        : ShieldCheck;
  return (
    <li className="grid gap-3 py-4 sm:grid-cols-[minmax(0,1fr)_6rem_6rem] sm:items-center sm:gap-4">
      <div className="flex min-w-0 items-start gap-3 sm:items-center">
        <GodModeIconTile icon={icon} tone="info" />
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm/5 font-medium">
            {t(`signInMethods.${method}`)}
          </p>
          <p className="text-xs/4.5 text-muted-foreground">
            {t(`signInMethods.${method}Description`)}
          </p>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-4 sm:contents">
        {AUDIENCES.map((audience) => {
          const passwordLocked = audience === "agent" && method === "password";
          const locked =
            passwordLocked || (emailOtpLocked && method === "emailOtp");
          const switchId = `${id}-${audience}`;
          const audienceLabel = t(
            audience === "agent"
              ? "signInMethods.staff"
              : "signInMethods.customers",
          );
          return (
            <div
              className="flex items-center gap-2 sm:justify-center"
              key={audience}
            >
              <Switch
                checked={passwordLocked ? true : current[audience][method]}
                disabled={locked}
                id={switchId}
                onCheckedChange={(value) => onToggle(audience, method, value)}
              />
              <Label className="sr-only" htmlFor={switchId}>
                {t("signInMethods.switchLabel", {
                  method: t(`signInMethods.${method}`),
                  audience: audienceLabel,
                })}
              </Label>
              <span
                aria-hidden="true"
                className="text-muted-foreground text-xs sm:hidden"
              >
                {audienceLabel}
              </span>
            </div>
          );
        })}
      </div>
    </li>
  );
}

function SaveDialog({
  request,
  revision,
  saved,
  onClose,
  onReload,
  onSaved,
}: {
  request: LocalAuthConfiguration;
  revision: string;
  saved: LocalAuthConfiguration;
  onClose: () => void;
  onReload: () => void;
  onSaved: () => void;
}) {
  const { t } = useTranslation("identityConnections");
  const queryClient = useQueryClient();
  const registrationChanged =
    request.staffSelfRegistrationEnabled !== saved.staffSelfRegistrationEnabled;
  const stepUp = useStepUpAction({
    requireSecondFactor: registrationChanged,
    operation: "auth_local_methods_update",
  });
  const changes = AUDIENCES.flatMap((audience) =>
    METHODS.filter(
      (method) => request[audience][method] !== saved[audience][method],
    ).map((method) => ({ audience, method, on: request[audience][method] })),
  );

  const save = useMutation({
    mutationFn: (body: LocalAuthConfiguration & { expectedRevision: string }) =>
      stepUp.run({ operation: "auth_local_methods_update", ...body }, (token) =>
        updateLocalAuthMethods(body, token),
      ),
    // One save writes both rows: the methods config and the self-registration switch.
    meta: {
      audits: {
        targets: () => [
          ...auditEntity("instance_auth_methods", "auth.local-methods", {
            kind: "instance",
          }),
          ...auditEntity(
            "staff_self_registration",
            "staff_self_registration_enabled",
            { kind: "instance" },
          ),
        ],
      },
    },
  });

  const submit = async () => {
    // The revision binds the save to what was read: a newer save elsewhere answers 409.
    const result = await save.mutateAsync({
      ...request,
      expectedRevision: revision,
    });
    if (!result.ok) return;
    queryClient.setQueryData(localAuthMethodsKey, result.value);
    toast.success(t("signInMethods.saved"));
    onSaved();
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !stepUp.busy) onClose();
      }}
      open
    >
      <DialogContent closeLabel={t("signInMethods.cancel")}>
        <DialogHeader>
          <DialogTitle>{t("signInMethods.confirmTitle")}</DialogTitle>
          <DialogDescription>
            {t("signInMethods.confirmDescription")}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-6">
          <ul className="list-disc space-y-1 ps-5 text-sm">
            {request.staffSelfRegistrationEnabled !==
              saved.staffSelfRegistrationEnabled && (
              <li>
                {t(
                  request.staffSelfRegistrationEnabled
                    ? "signInMethods.registrationOn"
                    : "signInMethods.registrationOff",
                )}
              </li>
            )}
            {changes.map((change) => (
              <li key={`${change.audience}-${change.method}`}>
                {t(
                  change.on
                    ? "signInMethods.changeOn"
                    : "signInMethods.changeOff",
                  {
                    method: t(`signInMethods.${change.method}`),
                    audience: t(
                      change.audience === "agent"
                        ? "signInMethods.staff"
                        : "signInMethods.customers",
                    ),
                  },
                )}
              </li>
            ))}
          </ul>
          {stepUp.needsFactorEnrollment ? (
            <Alert variant="error">
              <AlertDescription>{t("errors.enroll_factor")}</AlertDescription>
            </Alert>
          ) : (
            <StepUpFields action={stepUp} idPrefix="sign-in-methods" />
          )}
          <FailureAlert
            failure={stepUp.failure}
            onReload={onReload}
            title={t("signInMethods.failed")}
          />
        </div>
        <DialogFooter>
          <Button
            disabled={stepUp.busy}
            onClick={onClose}
            type="button"
            variant="outline"
          >
            {t("signInMethods.cancel")}
          </Button>
          <SaveButton
            disabled={!stepUp.busy && !stepUp.canRun}
            pending={stepUp.busy}
            success={false}
            savedLabel={t("common:actions.saved")}
            workingLabel={t("common:actions.saving")}
            announceSuccess={false}
            onClick={() => void submit()}
            type="button"
          >
            {t("signInMethods.confirm")}
          </SaveButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
