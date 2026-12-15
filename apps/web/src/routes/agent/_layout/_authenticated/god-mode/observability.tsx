import { createFileRoute } from "@tanstack/react-router";
import { apiFetch } from "@taskdesk/libs";
import {
  Alert,
  AlertDescription,
  Button,
  CopyButton,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  useDelayedPending,
} from "@taskdesk/ui";
import {
  Activity,
  Clock3,
  Database,
  Globe,
  KeyRound,
  Plug,
  ScrollText,
  Settings2,
  Shield,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import {
  GOD_MODE_PAGE_CLASS,
  GodModeRow,
  GodModeSection,
} from "@/components/god-mode/god-mode-surface";
import {
  FailureAlert,
  StepUpFields,
} from "@/components/god-mode/step-up-fields";
import PageTitle from "@/components/page-title";
import { getApiUrl } from "@/fetchers/get-api-url";
import { useStepUpAction } from "@/hooks/use-step-up-action";
import { formatDateTime } from "@/lib/format";

export const Route = createFileRoute(
  "/_layout/_authenticated/god-mode/observability",
)({ component: ObservabilitySettings });

const modules = [
  "http",
  "auth",
  "database",
  "jobs",
  "audit",
  "plugins",
  "realtime",
] as const;

const moduleIcons = {
  http: Globe,
  auth: Shield,
  database: Database,
  jobs: Clock3,
  audit: ScrollText,
  plugins: Plug,
  realtime: Activity,
} as const;

const levels = ["error", "warn", "info", "debug"] as const;
type Level = (typeof levels)[number];
type Settings = {
  version: number;
  logLevels: {
    default: Level;
    modules: Partial<Record<(typeof modules)[number], Level>>;
  };
  metricsTokenConfigured: boolean;
  metricsTokenRotatedAt: string | null;
};
type FactorPolicy = {
  mode:
    | "off"
    | "optional"
    | "required_staff"
    | "required_role"
    | "required_everyone";
  requiredRoleId: string | null;
};

function scrollToSection(id: string) {
  const section = document.getElementById(id);
  const heading = document.getElementById(`${id}-heading`);
  section?.scrollIntoView?.({ block: "start" });
  (heading ?? section)?.focus?.({ preventScroll: true });
}

function ObservabilitySettings() {
  const { t, i18n } = useTranslation("godModeSettings");
  const translateRef = useRef(t);
  translateRef.current = t;
  // `items` lets the trigger show the label rather than the raw policy value.
  const factorAudiences: Array<{ value: FactorPolicy["mode"]; label: string }> =
    [
      { value: "off", label: t("godModePlugins:states.disabled") },
      { value: "optional", label: t("observability.optional") },
      { value: "required_staff", label: t("observability.allStaff") },
      { value: "required_role", label: t("observability.selectedRole") },
      { value: "required_everyone", label: t("localFactorEveryone") },
    ];
  const [settings, setSettings] = useState<Settings | null>(null);
  const [factorPolicy, setFactorPolicy] = useState<FactorPolicy | null>(null);
  const [requiredRoleIdInput, setRequiredRoleIdInput] = useState("");
  const [sessionMaxDaysInput, setSessionMaxDaysInput] = useState("30");
  const sessionMaxDays = Number(sessionMaxDaysInput);
  const sessionMaxDaysValid =
    Number.isInteger(sessionMaxDays) &&
    sessionMaxDays >= 1 &&
    sessionMaxDays <= 90;
  const [oneTimeToken, setOneTimeToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const placeholderVisible = useDelayedPending(!settings && !error);
  const stepUp = useStepUpAction();
  const stepUpRequired = stepUp.stepUpRequired;

  const request = useCallback(async (path: string, init?: RequestInit) => {
    const response = await apiFetch(getApiUrl(path), {
      ...init,
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json", ...init?.headers },
    });
    const body = (await response.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (!response.ok)
      throw new Error(
        response.status === 409
          ? translateRef.current("observability.conflict")
          : translateRef.current("observability.requestFailed"),
      );
    return body;
  }, []);

  const refresh = useCallback(async () => {
    const [observability, localFactors] = await Promise.all([
      request("instance/observability"),
      request("instance/local-factor-policy"),
    ]);
    setSettings(observability as unknown as Settings);
    const policy = (localFactors as { policy: FactorPolicy }).policy;
    setFactorPolicy(policy);
    setRequiredRoleIdInput(policy.requiredRoleId ?? "");
    setSessionMaxDaysInput(
      String(
        (localFactors as { staffSessionMaxDays: number }).staffSessionMaxDays,
      ),
    );
  }, [request]);

  useEffect(() => {
    void refresh().catch(() =>
      setError(translateRef.current("observability.unavailable")),
    );
  }, [refresh]);

  async function saveLogLevels() {
    if (!settings) return;
    setPending(true);
    setError(null);
    try {
      setSettings(
        (await request("instance/observability", {
          method: "PATCH",
          body: JSON.stringify({
            version: settings.version,
            logLevels: settings.logLevels,
          }),
        })) as unknown as Settings,
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("observability.saveFailed"),
      );
    } finally {
      setPending(false);
    }
  }

  async function saveFactorPolicy() {
    if (!factorPolicy) return;
    setPending(true);
    setError(null);
    try {
      const requiredRoleId =
        factorPolicy.mode === "required_role"
          ? requiredRoleIdInput.trim()
          : null;
      const result = (await request("instance/local-factor-policy", {
        method: "PATCH",
        body: JSON.stringify({
          mode: factorPolicy.mode,
          requiredRoleId,
          staffSessionMaxDays: sessionMaxDays,
        }),
      })) as { policy: FactorPolicy; staffSessionMaxDays: number };
      setFactorPolicy(result.policy);
      setRequiredRoleIdInput(result.policy.requiredRoleId ?? "");
      setSessionMaxDaysInput(String(result.staffSessionMaxDays));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("observability.factorSaveFailed"),
      );
    } finally {
      setPending(false);
    }
  }

  async function rotateMetricsToken() {
    if (!settings) return;
    setPending(true);
    setError(null);
    setOneTimeToken(null);
    try {
      const result = await stepUp.run(
        {
          operation: "metrics_token_rotate",
          version: settings.version,
        },
        async (token) =>
          (await request("instance/observability/metrics-token/rotate", {
            method: "POST",
            ...(token
              ? { headers: { "X-TaskDesk-Step-Up-Token": token } }
              : {}),
            body: JSON.stringify({ version: settings.version }),
          })) as {
            version: number;
            token: string;
            metricsTokenRotatedAt: string;
          },
      );
      if (!result.ok) {
        return;
      }
      setOneTimeToken(result.value.token);
      await refresh();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("observability.rotateFailed"),
      );
    } finally {
      setPending(false);
    }
  }

  function changeLevel(
    key: "default" | (typeof modules)[number],
    value: Level,
  ) {
    setSettings((current) =>
      current
        ? {
            ...current,
            logLevels:
              key === "default"
                ? { ...current.logLevels, default: value }
                : {
                    ...current.logLevels,
                    modules: { ...current.logLevels.modules, [key]: value },
                  },
          }
        : current,
    );
  }

  const levelOptions = levels.map((level) => ({
    value: level,
    label: t(`observability.levels.${level}`),
  }));

  return (
    <>
      <PageTitle title={t("navigation:sidebar.observability")} />
      <div className={GOD_MODE_PAGE_CLASS}>
        <header className="space-y-3">
          <div className="space-y-1">
            <h1 className="text-xl/7 font-semibold tracking-tight">
              {t("navigation:sidebar.observability")}
            </h1>
            <p className="text-sm/5.5 text-muted-foreground">
              {t("observability.description")}
            </p>
          </div>
          {settings && !placeholderVisible ? (
            <nav
              aria-label={t("navigation:sidebar.observability")}
              className="flex flex-wrap gap-2"
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => scrollToSection("observability-log-levels")}
              >
                {t("observability.logLevels")}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => scrollToSection("observability-metrics-token")}
              >
                {t("observability.metricsToken")}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => scrollToSection("observability-factor-policy")}
              >
                {t("observability.factorPolicy")}
              </Button>
            </nav>
          ) : null}
        </header>

        {error ? (
          <Alert variant="error">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}

        {oneTimeToken ? (
          <Alert>
            <AlertDescription className="space-y-3">
              <p>
                <Trans
                  i18nKey="observability.copyToken"
                  ns="godModeSettings"
                  components={{ strong: <strong /> }}
                />
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="break-all rounded-md bg-muted px-2 py-1 font-mono text-xs">
                  {oneTimeToken}
                </code>
                <CopyButton
                  value={oneTimeToken}
                  label={t("common:actions.copy")}
                  copiedLabel={t("common:actions.copied")}
                />
              </div>
              <div>
                <Button onClick={() => setOneTimeToken(null)}>
                  {t("observability.tokenSaved")}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        ) : null}

        {settings && !placeholderVisible ? (
          <>
            <GodModeSection
              id="observability-log-levels"
              headingId="observability-log-levels-heading"
              title={t("observability.logLevels")}
            >
              <GodModeRow
                icon={Settings2}
                tone="info"
                inlineActionsOnMobile
                title={t("observability.defaultLevel")}
              >
                <Select
                  items={levelOptions}
                  value={settings.logLevels.default}
                  onValueChange={(value) =>
                    value && changeLevel("default", value as Level)
                  }
                >
                  <SelectTrigger
                    aria-label={t("observability.defaultLevel")}
                    className="w-28 sm:w-44"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {levels.map((level) => (
                      <SelectItem value={level} key={level}>
                        {t(`observability.levels.${level}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </GodModeRow>

              {modules.map((module) => (
                <GodModeRow
                  key={module}
                  icon={moduleIcons[module]}
                  tone="info"
                  inlineActionsOnMobile
                  title={
                    <span
                      className={module === "http" ? "uppercase" : "capitalize"}
                    >
                      {t(`observability.modules.${module}`)}
                    </span>
                  }
                >
                  <Select
                    items={levelOptions}
                    value={
                      settings.logLevels.modules[module] ??
                      settings.logLevels.default
                    }
                    onValueChange={(value) =>
                      value && changeLevel(module, value as Level)
                    }
                  >
                    <SelectTrigger
                      aria-label={t(`observability.modules.${module}`)}
                      className="w-28 sm:w-44"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {levels.map((level) => (
                        <SelectItem value={level} key={level}>
                          {t(`observability.levels.${level}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </GodModeRow>
              ))}

              <div className="flex flex-wrap items-center gap-3 py-4">
                <Button disabled={pending} onClick={() => void saveLogLevels()}>
                  {pending
                    ? t("identityConnections:common.saving")
                    : t("observability.saveLevels")}
                </Button>
              </div>
            </GodModeSection>

            <GodModeSection
              id="observability-metrics-token"
              headingId="observability-metrics-token-heading"
              title={t("observability.metricsToken")}
            >
              <GodModeRow
                icon={KeyRound}
                tone="success"
                title={t("observability.metricsToken")}
                description={
                  <div className="space-y-1">
                    <p>{t("observability.metricsHelp")}</p>
                    <p role="status" className="font-medium text-foreground">
                      {settings.metricsTokenRotatedAt
                        ? t(
                            settings.metricsTokenConfigured
                              ? "observability.configuredRotated"
                              : "observability.notConfiguredRotated",
                            {
                              when: formatDateTime(
                                settings.metricsTokenRotatedAt,
                                i18n.language,
                              ),
                            },
                          )
                        : t(
                            settings.metricsTokenConfigured
                              ? "observability.configured"
                              : "observability.notConfigured",
                          )}
                    </p>
                  </div>
                }
              >
                <Button
                  variant={stepUpRequired ? "default" : "outline"}
                  disabled={pending || !stepUp.canRun}
                  onClick={() => void rotateMetricsToken()}
                >
                  {stepUpRequired
                    ? t("observability.verifyFactor")
                    : t("identityConnections:scim.token.rotate")}
                </Button>
              </GodModeRow>

              {stepUpRequired ? (
                <div className="space-y-4 py-4">
                  <StepUpFields action={stepUp} idPrefix="observability" />
                  <FailureAlert
                    failure={stepUp.failure}
                    title={t("observability.rotateFailed")}
                    onReload={() => void refresh()}
                  />
                </div>
              ) : null}
            </GodModeSection>

            <GodModeSection
              id="observability-factor-policy"
              headingId="observability-factor-policy-heading"
              title={t("observability.factorPolicy")}
            >
              <GodModeRow
                icon={ShieldCheck}
                tone="warning"
                title={t("identityConnections:signInMethods.staff")}
                description={
                  <div className="space-y-1">
                    <p>{t("observability.factorHelp")}</p>
                    <p>{t("localFactorStaffOnlyHelp")}</p>
                  </div>
                }
              />

              <GodModeRow title={t("observability.requiredAudience")}>
                <Select
                  value={factorPolicy?.mode ?? "optional"}
                  items={factorAudiences}
                  onValueChange={(value) => {
                    if (!value) return;
                    setFactorPolicy((current) =>
                      current
                        ? {
                            ...current,
                            mode: value as FactorPolicy["mode"],
                            requiredRoleId:
                              value === "required_role"
                                ? current.requiredRoleId
                                : null,
                          }
                        : current,
                    );
                  }}
                >
                  <SelectTrigger
                    aria-label={t("observability.requiredAudience")}
                    className="w-full sm:w-56"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {factorAudiences.map(({ value, label }) => (
                      <SelectItem value={value} key={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </GodModeRow>

              {factorPolicy?.mode === "required_role" ? (
                <GodModeRow
                  title={
                    <Label htmlFor="factor-required-role-id">
                      {t("observability.roleId")}
                    </Label>
                  }
                >
                  <Input
                    id="factor-required-role-id"
                    className="w-full sm:w-56"
                    value={requiredRoleIdInput}
                    onChange={(event) =>
                      setRequiredRoleIdInput(event.target.value)
                    }
                    autoComplete="off"
                  />
                </GodModeRow>
              ) : null}

              <GodModeRow
                title={
                  <Label htmlFor="staff-session-max-days">
                    {t("observability.sessionMaxDays")}
                  </Label>
                }
                description={t("observability.sessionMaxDaysHelp")}
              >
                <Input
                  id="staff-session-max-days"
                  className="w-full tabular-nums sm:w-24"
                  type="number"
                  min={1}
                  max={90}
                  value={sessionMaxDaysInput}
                  onChange={(event) =>
                    setSessionMaxDaysInput(event.target.value)
                  }
                  aria-invalid={!sessionMaxDaysValid}
                />
              </GodModeRow>

              <div className="flex flex-wrap items-center gap-3 py-4">
                <Button
                  disabled={
                    pending ||
                    !factorPolicy ||
                    !sessionMaxDaysValid ||
                    (factorPolicy.mode === "required_role" &&
                      requiredRoleIdInput.trim().length === 0)
                  }
                  onClick={() => void saveFactorPolicy()}
                >
                  {pending
                    ? t("identityConnections:common.saving")
                    : t("observability.saveFactor")}
                </Button>
              </div>
            </GodModeSection>
          </>
        ) : error ? null : (
          <p
            role="status"
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          >
            {t("observability.loading")}
          </p>
        )}
      </div>
    </>
  );
}
