import { useMutation } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Input,
  Label,
  useDelayedPending,
} from "@taskdesk/ui";
import { ShieldCheck, Smartphone } from "lucide-react";
import type { FormEvent } from "react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { ChangePasswordCard } from "@/components/account/change-password-card";
import { SetPasswordCard } from "@/components/account/set-password-card";
import {
  FailureAlert,
  StepUpFields,
} from "@/components/god-mode/step-up-fields";
import PageTitle from "@/components/page-title";
import { ConnectedAccountsPanel } from "@/components/settings/connected-accounts-panel";
import { getApiUrl } from "@/fetchers/get-api-url";
import useChangePassword from "@/hooks/mutations/use-change-password";
import { useStepUpAction } from "@/hooks/use-step-up-action";
import { authClient } from "@/lib/auth-client";
import { parseAccountSecuritySearch, routes } from "@/lib/routes";
import { runSessionRotation } from "@/query-client";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/account/security",
)({
  component: AccountSecurity,
  validateSearch: parseAccountSecuritySearch,
});

type FactorStatus = {
  enabled: boolean;
  required: boolean;
  passwordRequiredForEnrollment: boolean;
  hasLocalPassword: boolean;
  localPasswordEnabled?: boolean;
  policyMode: string;
};

function AccountSecurity() {
  const { t } = useTranslation();
  const passwordChange = useChangePassword();
  const enrollmentStepUp = useStepUpAction({
    operation: "authenticator_enrollment",
  });
  const pendingCode = useRef<string | null>(null);
  const verifyTotp = useMutation({
    mutationFn: async () => {
      const totp = pendingCode.current;
      if (!totp) throw new Error("No verification code pending");
      const result = await runSessionRotation(() =>
        authClient.twoFactor.verifyTotp({ code: totp }),
      );
      if (result.error) throw new Error(t("auth:accountSecurity.codeError"));
    },
    meta: {
      audits: {
        targets: () => [
          {
            kind: "self",
            audience: "staff",
            section: "security",
          },
        ],
      },
    },
  });
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { enrollmentRequired, identityLinkIntent } = search;
  const [status, setStatus] = useState<FactorStatus | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [totpUri, setTotpUri] = useState<string | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [pendingBackupCodes, setPendingBackupCodes] = useState<string[] | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const placeholderVisible = useDelayedPending(!status && !error);

  const refresh = useCallback(async () => {
    const response = await fetch(getApiUrl("me/security/factors"), {
      credentials: "include",
      cache: "no-store",
    });
    if (!response.ok) throw new Error(t("auth:accountSecurity.unavailable"));
    setStatus((await response.json()) as FactorStatus);
  }, [t]);

  useEffect(() => {
    void refresh().catch(() => setError(t("auth:accountSecurity.unavailable")));
  }, [refresh, t]);

  async function beginEnrollment() {
    setPending(true);
    setError(null);
    try {
      const enable = async (token: string) => {
        const request = {
          ...(status?.passwordRequiredForEnrollment ? { password } : {}),
          issuer: "TaskDesk",
        };
        const csrfResponse = await fetch(getApiUrl("me/csrf-token"), {
          credentials: "include",
          cache: "no-store",
        });
        if (!csrfResponse.ok)
          throw new Error(t("auth:accountSecurity.enrollmentStartError"));
        const csrfPayload = (await csrfResponse.json()) as {
          token?: unknown;
        };
        if (typeof csrfPayload.token !== "string" || !csrfPayload.token)
          throw new Error(t("auth:accountSecurity.enrollmentStartError"));
        const headers: Record<string, string> = {
          "x-taskdesk-csrf": csrfPayload.token,
        };
        if (token) headers["x-taskdesk-step-up-token"] = token;
        const result = await authClient.twoFactor.enable(request, { headers });
        if (result.error || !result.data || result.data.method !== "totp")
          throw new Error(t("auth:accountSecurity.enrollmentStartError"));
        return result.data;
      };
      let data: { totpURI: string; backupCodes: string[] };
      if (status?.passwordRequiredForEnrollment) {
        data = await enable("");
      } else {
        const result = await enrollmentStepUp.run(
          { operation: "authenticator_enrollment" },
          enable,
          { writeErrors: "rethrow" },
        );
        if (!result.ok) return;
        data = result.value;
      }
      setTotpUri(data.totpURI);
      setPendingBackupCodes(data.backupCodes);
      setPassword("");
    } catch {
      setError(t("auth:accountSecurity.enrollmentStartError"));
    } finally {
      setPending(false);
    }
  }

  async function confirmEnrollment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      if (pendingCode.current) return;
      pendingCode.current = code;
      try {
        await verifyTotp.mutateAsync();
      } finally {
        pendingCode.current = null;
      }
      setTotpUri(null);
      setBackupCodes(pendingBackupCodes);
      setPendingBackupCodes(null);
      setCode("");
      await refresh();
    } catch {
      setError(t("auth:accountSecurity.codeError"));
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <PageTitle title={t("auth:accountSecurity.pageTitle")} />
      <div className="w-full max-w-[960px] space-y-6">
        <header className="space-y-1.5">
          <h1 className="text-xl/7 font-semibold tracking-tight">
            {t("auth:accountSecurity.pageTitle")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {status && status.hasLocalPassword === false
              ? t("auth:accountSecurity.descriptionNoPassword", {
                  defaultValue:
                    "Manage your sign-in methods and authenticator factor.",
                })
              : t("auth:accountSecurity.description")}
          </p>
        </header>
        <Suspense fallback={null}>
          <SettingsHistory
            target={{ kind: "self", audience: "staff", section: "security" }}
          />
        </Suspense>
        {(enrollmentRequired || status?.required) && !status?.enabled ? (
          <Alert>
            <AlertDescription>
              {t("auth:accountSecurity.required")}
            </AlertDescription>
          </Alert>
        ) : null}
        {error ? (
          <Alert variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {backupCodes ? (
          <Alert>
            <AlertDescription>
              <strong>{t("auth:accountSecurity.saveCodes")}</strong>
              <ul className="mt-3 list-inside list-disc font-mono">
                {backupCodes.map((value) => (
                  <li key={value}>{value}</li>
                ))}
              </ul>
              <Button className="mt-3" onClick={() => setBackupCodes(null)}>
                {t("auth:accountSecurity.savedCodes")}
              </Button>
            </AlertDescription>
          </Alert>
        ) : null}

        <section
          aria-labelledby="security-two-factor-heading"
          className="space-y-2.5"
        >
          <h2
            id="security-two-factor-heading"
            className="text-base/6 font-semibold tracking-tight"
          >
            {t("settings:accountSecurityGroups.twoFactor", {
              defaultValue: "Two-factor authentication",
            })}
          </h2>
          {!error && (!status || placeholderVisible) ? (
            <p
              role="status"
              style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
            >
              {t("auth:accountSecurity.loading")}
            </p>
          ) : status?.enabled ? (
            <Card className="border border-border px-4 sm:px-5">
              <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center sm:gap-3.5">
                  <span
                    aria-hidden="true"
                    className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-success/10 text-success-foreground sm:size-9"
                  >
                    <Smartphone className="size-[18px]" />
                  </span>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm/5 font-medium">
                        {t("auth:accountSecurity.enabled")}
                      </h3>
                      <Badge variant="success" size="sm">
                        {t("featureFlags:stateOn", { defaultValue: "On" })}
                      </Badge>
                    </div>
                    <p className="text-xs/4.5 text-muted-foreground">
                      {t("auth:accountSecurity.enabledDescription")}
                    </p>
                  </div>
                </div>
              </div>
            </Card>
          ) : totpUri ? (
            <Card className="border border-border">
              <CardContent className="space-y-4">
                <div className="flex items-start gap-3.5">
                  <span
                    aria-hidden="true"
                    className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-info/10 text-info-foreground"
                  >
                    <ShieldCheck className="size-[18px]" />
                  </span>
                  <div className="min-w-0 space-y-1">
                    <h3 className="text-base/6 font-semibold tracking-tight">
                      {t("auth:accountSecurity.scanTitle")}
                    </h3>
                    <p className="text-sm/5 text-muted-foreground">
                      {t("auth:accountSecurity.scanDescription")}
                    </p>
                  </div>
                </div>
                <code className="block max-h-28 overflow-auto break-all rounded-lg border border-border bg-muted p-3 text-xs">
                  {totpUri}
                </code>
                <form onSubmit={confirmEnrollment} className="space-y-3">
                  <div className="space-y-2">
                    <Label
                      className="block text-sm font-medium"
                      htmlFor="enrollment-code"
                    >
                      {t("auth:accountSecurity.codeLabel")}
                    </Label>
                    <Input
                      id="enrollment-code"
                      value={code}
                      onChange={(event) => setCode(event.target.value)}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      required
                    />
                  </div>
                  <Button type="submit" disabled={pending || code.length !== 6}>
                    {pending
                      ? t("auth:accountSecurity.verifying")
                      : t("auth:accountSecurity.verify")}
                  </Button>
                </form>
              </CardContent>
            </Card>
          ) : status?.policyMode === "off" && !status.required ? (
            <Card className="border border-border px-4 sm:px-5">
              <p className="py-4 text-sm/5 text-muted-foreground">
                {t("auth:accountSecurity.enrollmentDisabled")}
              </p>
            </Card>
          ) : status ? (
            <Card className="border border-border">
              <CardContent className="space-y-4">
                <div className="flex items-start gap-3.5">
                  <span
                    aria-hidden="true"
                    className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-muted text-foreground"
                  >
                    <Smartphone className="size-[18px]" />
                  </span>
                  <div className="min-w-0 space-y-1">
                    <h3 className="text-base/6 font-semibold tracking-tight">
                      {t("auth:accountSecurity.setupTitle")}
                    </h3>
                    <p className="text-sm/5 text-muted-foreground">
                      {t("auth:accountSecurity.setupDescription")}
                    </p>
                  </div>
                </div>
                {status.passwordRequiredForEnrollment ? (
                  <div className="space-y-2">
                    <Label
                      className="block text-sm font-medium"
                      htmlFor="factor-password"
                    >
                      Password
                    </Label>
                    <Input
                      id="factor-password"
                      type="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                    />
                  </div>
                ) : null}
                {!status.passwordRequiredForEnrollment ? (
                  <>
                    <StepUpFields
                      action={enrollmentStepUp}
                      idPrefix="authenticator-enrollment"
                      showAuthenticatorLink={false}
                    />
                    <FailureAlert
                      failure={enrollmentStepUp.failure}
                      title={t("auth:accountSecurity.enrollmentStartError")}
                    />
                  </>
                ) : null}
                <Button
                  disabled={
                    pending ||
                    (status.passwordRequiredForEnrollment &&
                      password.length === 0) ||
                    (!status.passwordRequiredForEnrollment &&
                      (enrollmentStepUp.isPending ||
                        (enrollmentStepUp.stepUpRequired !== false &&
                          enrollmentStepUp.availableMethods.length === 0)))
                  }
                  onClick={() => void beginEnrollment()}
                >
                  {pending
                    ? t("auth:accountSecurity.starting")
                    : t("auth:accountSecurity.setupButton")}
                </Button>
              </CardContent>
            </Card>
          ) : null}
        </section>

        {status && (!status.required || status.enabled) ? (
          <section
            aria-labelledby="security-signin-methods-heading"
            className="space-y-4"
          >
            <h2
              id="security-signin-methods-heading"
              className="text-base/6 font-semibold tracking-tight"
            >
              {t("settings:accountSecurityGroups.signInMethods", {
                defaultValue: "Sign-in methods",
              })}
            </h2>
            <div className="space-y-4">
              <ChangePasswordCard
                hasLocalPassword={status.hasLocalPassword === true}
                changePassword={passwordChange.mutateAsync}
              />
              {status.hasLocalPassword === false &&
              status.localPasswordEnabled === true ? (
                <SetPasswordCard onPasswordSet={refresh} />
              ) : null}
              <ConnectedAccountsPanel
                intentId={identityLinkIntent}
                onClearIntent={() =>
                  void navigate({
                    to: routes.accountSecurity.path,
                    search: parseAccountSecuritySearch({
                      ...search,
                      identityLinkIntent: undefined,
                    }),
                    replace: true,
                  })
                }
              />
            </div>
          </section>
        ) : null}
      </div>
    </>
  );
}
