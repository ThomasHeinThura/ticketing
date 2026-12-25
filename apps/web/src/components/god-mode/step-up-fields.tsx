import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Input,
  Label,
  SegmentedOtpInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@taskdesk/ui";
import { useTranslation } from "react-i18next";
import type { StepUpMethod } from "@/fetchers/god-mode/instance-users";
import type { StepUpAction, StepUpFailure } from "@/hooks/use-step-up-action";
import { routes } from "@/lib/routes";

export function StepUpFields({
  action,
  idPrefix,
  showAuthenticatorLink = true,
}: {
  action: StepUpAction;
  idPrefix: string;
  showAuthenticatorLink?: boolean;
}) {
  const { t } = useTranslation("identityConnections");
  if (action.stepUpRequired === false) return null;
  const labelFor = (method: StepUpMethod) =>
    method === "password"
      ? t("stepUp.password")
      : method === "totp"
        ? t("stepUp.authenticatorCode")
        : method === "backup_code"
          ? t("stepUp.backupCode")
          : method === "email_otp"
            ? t("stepUp.emailOtp", { defaultValue: "Email code" })
            : t("stepUp.ssoPromptLogin");
  const hasAvailableMethod =
    action.availableMethods.length > 0 &&
    action.availableMethods.includes(action.method);
  const localMethod =
    hasAvailableMethod && action.method !== "sso_prompt_login";
  return (
    <fieldset className="grid gap-3 rounded-md border p-4 sm:grid-cols-2">
      <legend className="px-1 text-sm font-medium">{t("stepUp.title")}</legend>
      <p className="text-sm text-muted-foreground sm:col-span-2">
        {t("stepUp.description")}
      </p>
      {action.isPending ? (
        <p className="text-sm text-muted-foreground sm:col-span-2">
          {t("common:empty.loading")}
        </p>
      ) : action.availableMethods.length === 0 ? (
        <Alert variant="error" className="sm:col-span-2">
          <AlertTitle>{t("stepUp.unavailable")}</AlertTitle>
          <AlertDescription className="space-y-2">
            <p>{t("stepUp.unavailableHelp")}</p>
            {showAuthenticatorLink ? (
              <a
                className="inline-block text-sm font-medium underline underline-offset-4"
                href={routes.accountSecurity.path}
              >
                {t("stepUp.setupAuthenticator")}
              </a>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : (
        <>
          {action.availableMethods.length > 1 ? (
            <div className="space-y-2">
              <Label htmlFor={`${idPrefix}-method`}>{t("stepUp.method")}</Label>
              <Select
                items={action.availableMethods.map((method) => ({
                  value: method,
                  label: labelFor(method),
                }))}
                disabled={action.busy}
                onValueChange={(value) => {
                  if (
                    value === "password" ||
                    value === "totp" ||
                    value === "backup_code" ||
                    value === "email_otp" ||
                    value === "sso_prompt_login"
                  )
                    action.setMethod(value as StepUpMethod);
                }}
                value={action.method}
              >
                <SelectTrigger id={`${idPrefix}-method`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {action.availableMethods.map((method) => (
                    <SelectItem key={method} value={method}>
                      {labelFor(method)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          {localMethod ? (
            <div
              className={
                action.method === "email_otp"
                  ? "space-y-2 sm:col-span-2"
                  : "space-y-2"
              }
            >
              <Label htmlFor={`${idPrefix}-secret`}>
                {labelFor(action.method)}
              </Label>
              {action.method === "email_otp" ? (
                <SegmentedOtpInput
                  aria-describedby={`${idPrefix}-email-otp-hint`}
                  disabled={action.busy}
                  id={`${idPrefix}-secret`}
                  onChange={action.setSecret}
                  value={action.secret}
                />
              ) : (
                <Input
                  autoComplete={
                    action.method === "password"
                      ? "current-password"
                      : "one-time-code"
                  }
                  disabled={action.busy}
                  id={`${idPrefix}-secret`}
                  inputMode={action.method === "totp" ? "numeric" : undefined}
                  onChange={(event) =>
                    action.setSecret(event.currentTarget.value)
                  }
                  type={action.method === "password" ? "password" : "text"}
                  value={action.secret}
                />
              )}
              {action.method === "email_otp" ? (
                <p
                  className={
                    !action.emailChallengeSent && action.resendCooldown > 0
                      ? "text-xs text-muted-foreground tabular-nums"
                      : "text-xs text-muted-foreground"
                  }
                  id={`${idPrefix}-email-otp-hint`}
                  role={action.emailChallengeSent ? "status" : undefined}
                >
                  {action.emailChallengeSent
                    ? t("stepUp.emailOtpSent", {
                        defaultValue:
                          "Enter the 6-digit code sent to your email address.",
                      })
                    : t("stepUp.emailOtpReady", {
                        defaultValue:
                          "Submit to send a 6-digit verification code to your email.",
                      })}
                  {!action.emailChallengeSent && action.resendCooldown > 0
                    ? ` (${action.resendCooldown}s)`
                    : null}
                </p>
              ) : null}
              {action.method === "email_otp" && action.emailChallengeSent && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="tabular-nums"
                  onClick={action.resendCode}
                  disabled={action.busy || action.resendCooldown > 0}
                >
                  {t("stepUp.resend")}
                  {action.resendCooldown > 0 && ` (${action.resendCooldown}s)`}
                </Button>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground sm:col-span-2">
              {t("stepUp.ssoPromptLoginDescription")}
            </p>
          )}
        </>
      )}
    </fieldset>
  );
}

/** Truthful, secret-free explanation of why a protected write did not happen. */
export function FailureAlert({
  failure,
  title,
  onReload,
}: {
  failure: StepUpFailure | null;
  title: string;
  onReload?: () => void;
}) {
  const { t } = useTranslation("identityConnections");
  if (!failure) return null;
  const description =
    failure.kind === "conflict"
      ? failure.currentVersion === null
        ? t("errors.conflict")
        : t("errors.conflictVersion", { version: failure.currentVersion })
      : t(`errors.${failure.kind}`);
  const reloadable =
    onReload &&
    (failure.kind === "conflict" ||
      failure.kind === "not_found" ||
      failure.kind === "invalid" ||
      failure.kind === "duplicate");
  return (
    <Alert variant="error">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{description}</p>
        {reloadable ? (
          <Button onClick={onReload} type="button" variant="outline">
            {t("common.reload")}
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
