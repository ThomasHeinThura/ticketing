import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { createFileRoute, useRouter, useSearch } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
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
import { ArrowLeft, RefreshCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { z } from "zod/v4";
import PageTitle from "@/components/page-title";
import { useOtpCooldown } from "@/hooks/use-otp-cooldown";
import { authClient } from "@/lib/auth-client";
import { getSafeRedirectPath } from "@/lib/safe-redirect";
import { signInRefusalKey } from "@/lib/sign-in-refusal";
import { toast } from "@/lib/toast";
import { AuthLayout } from "../../../components/auth/layout";

export const Route = createFileRoute("/auth/verify-otp")({
  component: VerifyOtp,
  validateSearch: (search: Record<string, unknown>) => ({
    email: search.email as string,
    invitationId: search.invitationId as string | undefined,
    redirect: search.redirect as string | undefined,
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
  const [resendCooldown, setResendCooldown, getRemainingCooldown] =
    useOtpCooldown(30);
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
    if (!redirect) {
      return "/auth/sign-in";
    }

    return `/auth/sign-in?redirect=${encodeURIComponent(redirect)}`;
  }, [redirect]);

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
      getRemainingCooldown() > 0
    )
      return;
    resendingRef.current = true;
    setIsResending(true);
    try {
      const result = await authClient.emailOtp.sendVerificationOtp({
        email,
        type: "sign-in",
      });

      if (result.error) {
        const status =
          typeof result.error === "object" &&
          result.error !== null &&
          "status" in result.error
            ? result.error.status
            : undefined;
        const retryAfter =
          typeof result.error === "object" &&
          result.error !== null &&
          "retryAfterSeconds" in result.error &&
          typeof result.error.retryAfterSeconds === "number" &&
          Number.isFinite(result.error.retryAfterSeconds) &&
          result.error.retryAfterSeconds > 0
            ? Math.ceil(result.error.retryAfterSeconds)
            : undefined;
        if (status === 429) {
          setResendCooldown(retryAfter ?? 60);
        }
        toast.error(
          result.error.message || t("auth:verifyOtp.toast.resendFailed"),
        );
        return;
      }

      toast.success(t("auth:verifyOtp.toast.resendSuccess"));
      setResendCooldown(30);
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

  return (
    <>
      <PageTitle title={t("auth:verifyOtp.pageTitle")} />
      <AuthLayout
        title={t("auth:verifyOtp.title")}
        subtitle={t("auth:verifyOtp.subtitle")}
      >
        <div className="space-y-4">
          <Alert>
            <AlertDescription className="text-xs">
              {t("auth:verifyOtp.codeSentTo", { email })}
            </AlertDescription>
          </Alert>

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
                  <FormItem>
                    <FormLabel className="text-sm font-medium sr-only">
                      {t("auth:verifyOtp.verificationCodeLabel")}
                    </FormLabel>
                    <FormControl>
                      <InputOTP
                        containerClassName="justify-center"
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
                  <ArrowLeft className="size-4" />
                  {t("auth:verifyOtp.changeEmail")}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={handleResendOtp}
                  disabled={isPending || isResending || coolingDown}
                  className="w-full"
                >
                  <RefreshCcw className="size-4" />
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
