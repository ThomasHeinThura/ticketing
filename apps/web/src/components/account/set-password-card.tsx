import { useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@taskdesk/libs";
import { Card, CardContent, Input, Label, SaveButton } from "@taskdesk/ui";
import { KeyRound } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FailureAlert,
  StepUpFields,
} from "@/components/god-mode/step-up-fields";
import { getApiUrl } from "@/fetchers/get-api-url";
import { useStepUpAction } from "@/hooks/use-step-up-action";
import { localPasswordSchema } from "@/lib/password-schema";
import { toast } from "@/lib/toast";

type Field = "newPassword" | "confirmPassword";

export function SetPasswordCard({
  onPasswordSet,
}: {
  onPasswordSet: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const stepUp = useStepUpAction({ operation: "initial_password_set" });
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<{ field: Field; message: string } | null>(
    null,
  );
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const newRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);

  function fail(field: Field, message: string) {
    setError({ field, message });
    if (field === "newPassword") {
      newRef.current?.focus();
    } else {
      confirmRef.current?.focus();
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setSaved(false);
    const result = localPasswordSchema(
      t("auth:signUpForm.passwordTooShort"),
      t("auth:changePassword.tooLong"),
    ).safeParse(newPassword);
    if (!result.success) {
      return fail(
        "newPassword",
        result.error.issues[0]?.message ?? t("auth:changePassword.failed"),
      );
    }
    if (newPassword !== confirmPassword) {
      return fail("confirmPassword", t("auth:changePassword.mismatch"));
    }
    setError(null);
    setPending(true);
    try {
      const result = await stepUp.run(
        { operation: "initial_password_set" },
        async (token) => {
          const response = await apiFetch(getApiUrl("me/security/password"), {
            method: "POST",
            credentials: "include",
            cache: "no-store",
            headers: {
              "content-type": "application/json",
              ...(token ? { "x-taskdesk-step-up-token": token } : {}),
            },
            body: JSON.stringify({ newPassword }),
          });
          if (!response.ok) {
            throw new Error(t("auth:changePassword.failed"));
          }
          return response;
        },
        { writeErrors: "rethrow" },
      );
      if (!result.ok) return;
      setNewPassword("");
      setConfirmPassword("");
      setSaved(true);
      toast.success(
        t("auth:setPassword.success", { defaultValue: "Local password set" }),
      );
      await queryClient.invalidateQueries({
        queryKey: ["god-mode", "step-up-factor"],
      });
      await onPasswordSet();
    } catch {
      setError({
        field: "newPassword",
        message: t("auth:changePassword.failed"),
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <Card className="border border-border">
      <CardContent className="space-y-4">
        <div className="flex items-start gap-3.5">
          <span
            aria-hidden="true"
            className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-info/10 text-info-foreground"
          >
            <KeyRound className="size-[18px]" />
          </span>
          <div className="min-w-0 space-y-1">
            <h3 className="text-base/6 font-semibold tracking-tight">
              {t("auth:setPassword.title", {
                defaultValue: "Set local password",
              })}
            </h3>
            <p className="text-sm/5 text-muted-foreground">
              {t("auth:setPassword.description", {
                defaultValue:
                  "Add a local password as an optional sign-in and verification method for your account.",
              })}
            </p>
          </div>
        </div>
        <form onSubmit={submit} className="space-y-4" noValidate>
          <div className="space-y-2">
            <Label htmlFor="set-new-password">
              {t("auth:changePassword.newPassword")}
            </Label>
            <Input
              ref={newRef}
              id="set-new-password"
              type="password"
              autoComplete="new-password"
              value={newPassword}
              onChange={(event) => setNewPassword(event.target.value)}
            />
            {error?.field === "newPassword" ? (
              <p className="text-sm text-destructive" role="alert">
                {error.message}
              </p>
            ) : null}
          </div>
          <div className="space-y-2">
            <Label htmlFor="set-confirm-password">
              {t("auth:changePassword.confirmPassword")}
            </Label>
            <Input
              ref={confirmRef}
              id="set-confirm-password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
            />
            {error?.field === "confirmPassword" ? (
              <p className="text-sm text-destructive" role="alert">
                {error.message}
              </p>
            ) : null}
          </div>
          <StepUpFields
            action={stepUp}
            idPrefix="set-password-step-up"
            showAuthenticatorLink={false}
          />
          <FailureAlert
            failure={stepUp.failure}
            title={t("auth:changePassword.failed")}
          />
          <SaveButton
            type="submit"
            pending={pending}
            success={saved}
            savedLabel={t("common:actions.saved")}
            workingLabel={t("common:actions.saving")}
            announceSuccess={false}
          >
            {t("auth:setPassword.submit", {
              defaultValue: "Set password",
            })}
          </SaveButton>
        </form>
      </CardContent>
    </Card>
  );
}
