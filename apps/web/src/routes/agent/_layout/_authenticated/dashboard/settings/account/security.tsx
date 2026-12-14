import { useMutation } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  Input,
  useDelayedPending,
} from "@taskdesk/ui";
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
import PageTitle from "@/components/page-title";
import { ConnectedAccountsPanel } from "@/components/settings/connected-accounts-panel";
import { getApiUrl } from "@/fetchers/get-api-url";
import useChangePassword from "@/hooks/mutations/use-change-password";
import { authClient } from "@/lib/auth-client";
import { parseAccountSecuritySearch, routes } from "@/lib/routes";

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
  const pendingCode = useRef<string | null>(null);
  const verifyTotp = useMutation({
    mutationFn: async () => {
      const totp = pendingCode.current;
      if (!totp) throw new Error("No verification code pending");
      const result = await authClient.twoFactor.verifyTotp({ code: totp });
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
      const result = await authClient.twoFactor.enable({
        ...(status?.passwordRequiredForEnrollment ? { password } : {}),
        issuer: "TaskDesk",
      });
      if (result.error || !result.data || result.data.method !== "totp")
        throw new Error(t("auth:accountSecurity.enrollmentStartError"));
      setTotpUri(result.data.totpURI);
      setPendingBackupCodes(result.data.backupCodes);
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
      <div className="mx-auto max-w-4xl space-y-6">
        <header className="space-y-2">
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
        {status && (!status.required || status.enabled) ? (
          <>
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
          </>
        ) : null}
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
        {!error && (!status || placeholderVisible) ? (
          <p
            role="status"
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          >
            {t("auth:accountSecurity.loading")}
          </p>
        ) : status?.enabled ? (
          <Card>
            <CardContent className="space-y-3">
              <h2 className="text-base/6 font-semibold tracking-tight">
                {t("auth:accountSecurity.enabled")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t("auth:accountSecurity.enabledDescription")}
              </p>
            </CardContent>
          </Card>
        ) : totpUri ? (
          <Card>
            <CardContent className="space-y-4">
              <h2 className="text-base/6 font-semibold tracking-tight">
                {t("auth:accountSecurity.scanTitle")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t("auth:accountSecurity.scanDescription")}
              </p>
              <code className="block max-h-28 overflow-auto break-all rounded bg-muted p-3 text-xs">
                {totpUri}
              </code>
              <form onSubmit={confirmEnrollment} className="space-y-3">
                <label
                  className="block space-y-2 text-sm font-medium"
                  htmlFor="enrollment-code"
                >
                  {t("auth:accountSecurity.codeLabel")}
                </label>
                <Input
                  id="enrollment-code"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  required
                />
                <Button type="submit" disabled={pending || code.length !== 6}>
                  {pending
                    ? t("auth:accountSecurity.verifying")
                    : t("auth:accountSecurity.verify")}
                </Button>
              </form>
            </CardContent>
          </Card>
        ) : status?.policyMode === "off" && !status.required ? (
          <p className="text-sm text-muted-foreground">
            {t("auth:accountSecurity.enrollmentDisabled")}
          </p>
        ) : status ? (
          <Card>
            <CardContent className="space-y-3">
              <h2 className="text-base/6 font-semibold tracking-tight">
                {t("auth:accountSecurity.setupTitle")}
              </h2>
              <p className="text-sm text-muted-foreground">
                {t("auth:accountSecurity.setupDescription")}
              </p>
              {status.passwordRequiredForEnrollment ? (
                <>
                  <label
                    className="block space-y-2 text-sm font-medium"
                    htmlFor="factor-password"
                  >
                    Password
                  </label>
                  <Input
                    id="factor-password"
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </>
              ) : null}
              <Button
                disabled={
                  pending ||
                  (status.passwordRequiredForEnrollment &&
                    password.length === 0)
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
      </div>
    </>
  );
}
