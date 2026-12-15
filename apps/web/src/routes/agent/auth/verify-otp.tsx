import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { createFileRoute, useRouter, useSearch } from "@tanstack/react-router";
import {
  Button,
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from "@taskdesk/ui";
import { REGEXP_ONLY_DIGITS } from "input-otp";
import { ArrowLeft, Mail, RefreshCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { z } from "zod/v4";
import PageTitle from "@/components/page-title";
import { useOtpCooldown } from "@/hooks/use-otp-cooldown";
import { authClient } from "@/lib/auth-client";
import {
  parseRetryAfterHeaders,
  resolveRetryAfterSeconds,
} from "@/lib/retry-after";
import { getSafeRedirectPath } from "@/lib/safe-redirect";
import { signInRefusalKey } from "@/lib/sign-in-refusal";
import { toast } from "@/lib/toast";
import { AuthLayout } from "../../../components/auth/layout";

export const Route = createFileRoute("/auth/verify-otp")({
  component: VerifyOtp,
  validateSearch: (search: Record<string, unknown>) => ({
    email: typeof search.email === "string" ? search.email.trim() : "",
    invitationId:
      typeof search.invitationId === "string" ? search.invitationId : undefined,
    redirect: typeof search.redirect === "string" ? search.redirect : undefined,
  }),
});

function VerifyOtp() {
  const { t } = useTranslation();
  const { history } = useRouter();
  const { email, invitationId, redirect } = useSearch({
    from: "/auth/verify-otp",
  });
  const [isPending, setIsPending] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const normalizedEmail = (email ?? "").trim().toLowerCase();
  const [emailCooldown, setEmailCooldown, getRemainingEmailCooldown] =
    useOtpCooldown(30);
  const [lockoutCooldown, setLockoutCooldown, getRemainingLockout] =
    useOtpCooldown(0);
  const ordinaryDeadlinesRef = useRef<Record<string, number>>(
    normalizedEmail ? { [normalizedEmail]: Date.now() + 30_000 } : {},
  );
  const previousEmailRef = useRef(normalizedEmail);
  useEffect(() => {
    if (previousEmailRef.current === normalizedEmail) return;
    previousEmailRef.current = normalizedEmail;
    if (!normalizedEmail) {
      setEmailCooldown(0);
      return;
    }
    const existing = ordinaryDeadlinesRef.current[normalizedEmail];
    if (existing !== undefined) {
      const remaining =
        existing > Date.now() ? Math.ceil((existing - Date.now()) / 1000) : 0;
      setEmailCooldown(remaining);
      return;
    }
    ordinaryDeadlinesRef.current[normalizedEmail] = Date.now() + 30_000;
    setEmailCooldown(30);
  }, [normalizedEmail, setEmailCooldown]);
  const resendCooldown = Math.max(lockoutCooldown, emailCooldown);
  const coolingDown = resendCooldown > 0;
  const submittingRef = useRef(false);
  const resendingRef = useRef(false);

  const verifyOtpSchema = useMemo(
    () =>
      z.object({
        otp: z.string().length(6, t("auth:verifyOtp.validation.codeLength")),
      }),
    [t],
  );

  type VerifyOtpFormValues = z.infer<typeof verifyOtpSchema>;

  const form = useForm<VerifyOtpFormValues>({
    resolver: standardSchemaResolver(verifyOtpSchema),
    defaultValues: { otp: "" },
  });

  const safeRedirect = useMemo(() => getSafeRedirectPath(redirect), [redirect]);

  const signInPath = useMemo(() => {
    const params = new URLSearchParams();
    if (invitationId) {
      params.set("invitationId", invitationId);
    }
    if (safeRedirect) {
      params.set("redirect", safeRedirect);
    }
    const query = params.toString();
    return query ? `/auth/sign-in?${query}` : "/auth/sign-in";
  }, [invitationId, safeRedirect]);

  const onSubmit = useCallback(
    async (data: VerifyOtpFormValues) => {
      if (submittingRef.current || resendingRef.current) return;
      submittingRef.current = true;
      setIsPending(true);
      let signedIn = false;
      try {
        // A first-time OTP sign-in creates the account, so instances with
        // DISABLE_REGISTRATION=true reject it unless the request carries the
        // invitation the visitor arrived with.
        const result = await authClient.signIn.emailOtp(
          {
            email,
            otp: data.otp,
          },
          invitationId
            ? { headers: { "x-invitation-id": invitationId } }
            : undefined,
        );

        if (result.error) {
          const refusal = signInRefusalKey(result.error);
          toast.error(
            refusal
              ? t(refusal)
              : result.error.message || t("auth:verifyOtp.toast.invalidCode"),
          );
          return;
        }

        signedIn = true;
        toast.success(t("auth:verifyOtp.toast.signedInSuccess"));
        if (safeRedirect) {
          history.push(safeRedirect);
        } else if (invitationId) {
          history.push(`/invitation/accept/${invitationId}`);
        } else {
          history.push("/dashboard");
        }
      } catch (error) {
        toast.error(
          error instanceof Error
            ? error.message
            : t("auth:verifyOtp.toast.verifyFailed"),
        );
      } finally {
        if (!signedIn) {
          submittingRef.current = false;
          setIsPending(false);
        }
      }
    },
    [email, invitationId, history, safeRedirect, t],
  );

  useEffect(() => {
    const subscription = form.watch((value, { name }) => {
      if (
        name === "otp" &&
        value.otp?.length === 6 &&
        !submittingRef.current &&
        !resendingRef.current
      ) {
        void form.handleSubmit(onSubmit)();
      }
    });
    return () => subscription.unsubscribe();
  }, [form, onSubmit]);

  const handleResendOtp = async () => {
    if (
      submittingRef.current ||
      resendingRef.current ||
      resendCooldown > 0 ||
      getRemainingLockout() > 0 ||
      getRemainingEmailCooldown() > 0
    )
      return;
    resendingRef.current = true;
    setIsResending(true);
    try {
      let headerStatus: number | null = null;
      let headerRetryAfter: number | null = null;
      const result = await authClient.emailOtp.sendVerificationOtp({
        email,
        type: "sign-in",
        fetchOptions: {
          onResponse: ({ response }) => {
            headerStatus = response.status;
            if (response.status === 429) {
              headerRetryAfter = parseRetryAfterHeaders(response.headers);
            }
          },
        },
      });

      if (result.error) {
        const status =
          typeof result.error === "object" &&
          result.error !== null &&
          "status" in result.error
            ? result.error.status
            : undefined;
        if (status === 429 || headerStatus === 429) {
          setLockoutCooldown(
            resolveRetryAfterSeconds(headerRetryAfter, result.error),
          );
        }
        toast.error(
          result.error.message || t("auth:verifyOtp.toast.resendFailed"),
        );
        return;
      }

      toast.success(t("auth:verifyOtp.toast.resendSuccess"));
      if (normalizedEmail) {
        ordinaryDeadlinesRef.current[normalizedEmail] = Date.now() + 30_000;
      }
      setEmailCooldown(30);
      form.reset();
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("auth:verifyOtp.toast.resendFailed"),
      );
    } finally {
      resendingRef.current = false;
      setIsResending(false);
    }
  };

  if (!normalizedEmail) {
    return (
      <AuthLayout title={t("auth:verifyOtp.title")}>
        <Button className="w-full" onClick={() => history.push(signInPath)}>
          {t("auth:verifyOtp.changeEmail")}
        </Button>
      </AuthLayout>
    );
  }

  return (
    <>
      <PageTitle title={t("auth:verifyOtp.pageTitle")} />
      <AuthLayout
        title={t("auth:verifyOtp.title")}
        subtitle={t("auth:verifyOtp.subtitle")}
      >
        <div className="space-y-5">
          <div className="flex flex-col items-center gap-3 text-center">
            <span
              aria-hidden="true"
              className="grid size-12 place-items-center rounded-2xl bg-muted text-foreground"
            >
              <Mail className="size-6" />
            </span>
            <p className="text-sm/5 text-muted-foreground break-words">
              {t("auth:verifyOtp.codeSentTo", { email })}
            </p>
          </div>

          <Form {...form}>
            <form
              onSubmit={(event) => {
                event.preventDefault();
                if (submittingRef.current || resendingRef.current) return;
                void form.handleSubmit(onSubmit)(event);
              }}
              className="space-y-4"
            >
              <FormField
                control={form.control}
                name="otp"
                render={({ field, fieldState }) => (
                  <FormItem className="text-center">
                    <FormLabel className="text-sm font-medium sr-only">
                      {t("auth:verifyOtp.verificationCodeLabel")}
                    </FormLabel>
                    <FormControl>
                      <InputOTP
                        containerClassName="justify-center max-w-full"
                        maxLength={6}
                        value={field.value}
                        onChange={field.onChange}
                        onBlur={field.onBlur}
                        pasteTransformer={(pasted) =>
                          pasted.replace(/\D/g, "").slice(0, 6)
                        }
                        pattern={REGEXP_ONLY_DIGITS}
                        autoComplete="one-time-code"
                        inputMode="numeric"
                        name="one-time-code"
                      >
                        <InputOTPGroup className="gap-1.5">
                          <InputOTPSlot index={0} />
                          <InputOTPSlot index={1} />
                          <InputOTPSlot index={2} />
                        </InputOTPGroup>
                        <InputOTPSeparator />
                        <InputOTPGroup className="gap-1.5">
                          <InputOTPSlot index={3} />
                          <InputOTPSlot index={4} />
                          <InputOTPSlot index={5} />
                        </InputOTPGroup>
                      </InputOTP>
                    </FormControl>
                    <FormMessage>{fieldState.error?.message}</FormMessage>
                  </FormItem>
                )}
              />

              <Button
                type="submit"
                disabled={isPending || isResending}
                className="w-full"
              >
                {isPending
                  ? t("auth:verifyOtp.verifying")
                  : t("auth:verifyOtp.verifyAndSignIn")}
              </Button>

              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => history.push(signInPath)}
                  className="w-full"
                >
                  <ArrowLeft className="size-4" aria-hidden="true" />
                  {t("auth:verifyOtp.changeEmail")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={handleResendOtp}
                  disabled={isPending || isResending || coolingDown}
                  className="w-full"
                >
                  <RefreshCcw className="size-4" aria-hidden="true" />
                  <span className="tabular-nums">
                    {resendCooldown > 0
                      ? `${t("auth:verifyOtp.resend")} (${resendCooldown}s)`
                      : t("auth:verifyOtp.resend")}
                  </span>
                </Button>
              </div>
            </form>
          </Form>
        </div>
      </AuthLayout>
    </>
  );
}
