import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  LoadingStatus,
  SegmentedOtpInput,
  Separator,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import type { FormEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getPortalAuthMethods } from "@/fetchers/customer-invitation";
import { getPublicBranding } from "@/fetchers/god-mode/instance-branding";
import { useOtpCooldown } from "@/hooks/use-otp-cooldown";
import { portalAuthClient } from "@/lib/portal-auth-client";
import { routes } from "@/lib/portal-route-builders";
import {
  type PortalSignInStage,
  parsePortalSignInSearch,
  safePortalRedirect,
} from "@/lib/portal-route-search";
import {
  parseRetryAfterHeaders,
  resolveRetryAfterSeconds,
} from "@/lib/retry-after";
import { signInRefusalKey } from "@/lib/sign-in-refusal";

export const Route = createFileRoute("/sign-in")({
  validateSearch: parsePortalSignInSearch,
  component: PortalSignIn,
});

const emailStorageKey = "taskdesk:portal-sign-in-email";

function readStoredEmail() {
  try {
    return window.sessionStorage.getItem(emailStorageKey) ?? "";
  } catch {
    return "";
  }
}

function storeEmail(email: string | null) {
  try {
    if (email) window.sessionStorage.setItem(emailStorageKey, email);
    else window.sessionStorage.removeItem(emailStorageKey);
  } catch {
    // The current page can still complete sign-in when browser storage is disabled.
  }
}

function PortalSignIn() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const navigate = useNavigate({ from: Route.fullPath });
  const search = Route.useSearch();
  const [customLogoFailedUrl, setCustomLogoFailedUrl] = useState<string | null>(
    null,
  );
  const branding = useQuery({
    queryKey: ["public", "branding"],
    queryFn: getPublicBranding,
    staleTime: 60_000,
    retry: false,
  });
  const customLogoUrl = branding.data?.logoUrl ?? null;
  const showCustomLogo = Boolean(
    customLogoUrl && customLogoFailedUrl !== customLogoUrl,
  );
  const authMethods = useQuery({
    queryKey: ["portal", "auth-methods"],
    queryFn: getPortalAuthMethods,
    staleTime: 60_000,
  });
  const placeholderVisible = useDelayedPending(authMethods.isPending);
  // Checked again where it is used, so no route or router change can let an unchecked value
  // through: only a same-origin portal path is ever a destination.
  const safeRedirect = safePortalRedirect(search.redirect);
  // The invitation and the page to return to survive every stage change.
  const carriedSearch = useMemo(
    () => ({
      ...(search.invitationId ? { invitationId: search.invitationId } : {}),
      ...(safeRedirect ? { redirect: safeRedirect } : {}),
    }),
    [search.invitationId, safeRedirect],
  );
  // After sign-in: the requested portal page, else the Dashboard.
  const returnTo = safeRedirect ?? routes.portalHome.path;
  const [stage, setStage] = useState<PortalSignInStage>(search.stage);
  const [factor, setFactor] = useState(search.factor);
  const [email, setEmail] = useState(readStoredEmail);
  const normalizedEmail = email.trim().toLowerCase();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const pendingRef = useRef(false);
  const resendingRef = useRef(false);
  const stageRef = useRef(stage);
  stageRef.current = stage;
  const normalizedEmailRef = useRef(normalizedEmail);
  normalizedEmailRef.current = normalizedEmail;
  const ordinaryDeadlinesRef = useRef<Record<string, number>>({});
  const [emailCooldown, setEmailCooldown, getRemainingEmailCooldown] =
    useOtpCooldown(0);
  const [lockoutCooldown, setLockoutCooldown, getRemainingLockout] =
    useOtpCooldown(0);
  useEffect(() => {
    const deadline = normalizedEmail
      ? (ordinaryDeadlinesRef.current[normalizedEmail] ?? 0)
      : 0;
    const remaining =
      deadline > Date.now() ? Math.ceil((deadline - Date.now()) / 1000) : 0;
    setEmailCooldown(remaining);
  }, [normalizedEmail, setEmailCooldown]);
  const resendCooldown = Math.max(lockoutCooldown, emailCooldown);
  const coolingDown = resendCooldown > 0;
  const [magicLinkSent, setMagicLinkSent] = useState(false);
  const [otpResent, setOtpResent] = useState(false);
  const [pending, setPending] = useState(false);
  const [resending, setResending] = useState(false);
  const lastFocusTick = useRef(0);
  const [focusTick, setFocusTick] = useState(0);
  const [failed, setFailed] = useState(
    () =>
      new URLSearchParams(window.location.search).get("identity_error") ===
      "sign_in_failed",
  );
  // A-05: a stable refusal code (staff on the portal host, a customer without portal access)
  // gets its own translated message; every other failure keeps the generic one.
  const [refusalKey, setRefusalKey] = useState<string | null>(null);

  useEffect(() => {
    stageRef.current = search.stage;
    setStage(search.stage);
    setFactor(search.factor);
  }, [search.factor, search.stage]);

  useEffect(() => {
    if ((stage === "password" || stage === "factor") && !email) {
      setStage("email");
      void navigate({
        to: "/sign-in",
        search: {
          stage: "email",
          factor: "totp",
          ...carriedSearch,
        },
        replace: true,
      });
    }
  }, [carriedSearch, email, navigate, stage]);

  // Stage changes replace the whole form (and OTP resend disables the Resend button while
  // staying on `stage === "otp"`), so move focus to the stage's primary control.
  useEffect(() => {
    if (focusTick === lastFocusTick.current) return;
    lastFocusTick.current = focusTick;
    const id =
      stage === "email"
        ? "portal-email"
        : stage === "password"
          ? "portal-password"
          : stage === "otp"
            ? "portal-email-otp"
            : "portal-factor-code";
    document.getElementById(id)?.focus();
  }, [focusTick, stage]);

  function fail(error: unknown = null) {
    setRefusalKey(signInRefusalKey(error));
    setFailed(true);
  }

  function isBusy() {
    return pending || pendingRef.current || resendingRef.current;
  }

  function updateStage(next: PortalSignInStage, nextFactor = factor) {
    stageRef.current = next;
    setFocusTick((count) => count + 1);
    setFailed(false);
    setCode("");
    setStage(next);
    setFactor(nextFactor);
    if (next !== "otp") setOtpResent(false);
    void navigate({
      to: "/sign-in",
      search: {
        stage: next,
        factor: nextFactor,
        ...carriedSearch,
      },
      replace: true,
    });
  }

  async function finishSignIn() {
    queryClient.clear();
    // The portal root swaps this page out of its sign-in frame as soon as the location changes,
    // which can remount this component before the navigation commits. The remounted page reads
    // the email back from storage; if it were already cleared it would see "password stage, no
    // email", reset itself to the email stage and cancel the navigation (a sign-in loop). Keep
    // the stored address until the navigation has finished.
    try {
      if (search.invitationId) {
        await navigate({
          to: routes.portalInvite.path,
          params: { id: search.invitationId },
        });
        return;
      }
      await navigate({ href: returnTo });
    } finally {
      storeEmail(null);
    }
  }

  async function submitPassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy()) return;
    pendingRef.current = true;
    setPending(true);
    setFailed(false);
    try {
      const result = await portalAuthClient.signIn.email({ email, password });
      if (result.error) {
        fail(result.error);
        return;
      }
      if (
        result.data &&
        "twoFactorRedirect" in result.data &&
        result.data.twoFactorRedirect === true
      ) {
        updateStage("factor", "totp");
        return;
      }
      const session = await portalAuthClient.getSession();
      if (session.error || !session.data?.session) {
        fail();
        return;
      }
      await finishSignIn();
    } catch {
      fail();
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  async function submitFactor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy()) return;
    pendingRef.current = true;
    setPending(true);
    setFailed(false);
    try {
      const { portalProviderAuthClient } = await import(
        "@/lib/portal-auth-providers"
      );
      const result =
        factor === "backup"
          ? await portalProviderAuthClient.twoFactor.verifyBackupCode({ code })
          : await portalProviderAuthClient.twoFactor.verifyTotp({ code });
      if (result.error) {
        fail(result.error);
        return;
      }
      const session = await portalAuthClient.getSession();
      if (session.error || !session.data?.session) {
        fail();
        return;
      }
      // Reauthentication can bypass sidebar sign-out; discard the former identity.
      await finishSignIn();
    } catch {
      fail();
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  async function sendEmailOtp() {
    if (
      !authMethods.data?.emailOtp ||
      !normalizedEmail ||
      isBusy() ||
      getRemainingLockout() > 0 ||
      getRemainingEmailCooldown() > 0 ||
      (ordinaryDeadlinesRef.current[normalizedEmail] ?? 0) > Date.now()
    )
      return;
    const initiatingStage = stageRef.current;
    const initiatingEmail = normalizedEmailRef.current;
    const wasOtpStage = initiatingStage === "otp";
    resendingRef.current = true;
    setResending(true);
    setFailed(false);
    setOtpResent(false);
    try {
      const { portalProviderAuthClient } = await import(
        "@/lib/portal-auth-providers"
      );
      let headerStatus: number | null = null;
      let headerRetryAfter: number | null = null;
      const result =
        await portalProviderAuthClient.emailOtp.sendVerificationOtp({
          email,
          type: "sign-in",
          fetchOptions: {
            ...(search.invitationId
              ? { headers: { "x-taskdesk-invitation-id": search.invitationId } }
              : {}),
            onResponse: ({ response }) => {
              headerStatus = response.status;
              if (response.status === 429) {
                headerRetryAfter = parseRetryAfterHeaders(response.headers);
              }
            },
          },
        });
      const sameContext =
        stageRef.current === initiatingStage &&
        normalizedEmailRef.current === initiatingEmail;
      if (result.error) {
        const errorObj = result.error as {
          status?: unknown;
          retryAfterSeconds?: unknown;
        };
        if (errorObj.status === 429 || headerStatus === 429) {
          setLockoutCooldown(
            resolveRetryAfterSeconds(headerRetryAfter, result.error),
          );
        }
        if (sameContext) fail(result.error);
        return;
      }
      ordinaryDeadlinesRef.current[initiatingEmail] = Date.now() + 30_000;
      if (normalizedEmailRef.current === initiatingEmail) {
        setEmailCooldown(30);
      }
      if (!sameContext) return;
      storeEmail(email);
      setOtpResent(wasOtpStage);
      updateStage("otp");
    } catch {
      if (
        stageRef.current === initiatingStage &&
        normalizedEmailRef.current === initiatingEmail
      ) {
        fail();
      }
    } finally {
      resendingRef.current = false;
      setResending(false);
    }
  }

  async function submitEmailOtp(otp: string) {
    if (isBusy() || !email || !/^\d{6}$/.test(otp)) return;
    pendingRef.current = true;
    setPending(true);
    setFailed(false);
    setOtpResent(false);
    let signedIn = false;
    try {
      const { portalProviderAuthClient } = await import(
        "@/lib/portal-auth-providers"
      );
      const result = await portalProviderAuthClient.signIn.emailOtp({
        email,
        otp,
        fetchOptions: search.invitationId
          ? { headers: { "x-taskdesk-invitation-id": search.invitationId } }
          : undefined,
      });
      if (result.error) {
        fail(result.error);
        return;
      }
      const session = await portalAuthClient.getSession();
      if (session.error || !session.data?.session) {
        fail();
        return;
      }
      await finishSignIn();
      signedIn = true;
    } catch {
      fail();
    } finally {
      if (!signedIn) {
        pendingRef.current = false;
        setPending(false);
      }
    }
  }

  async function sendMagicLink() {
    if (!authMethods.data?.magicLink || !email.trim() || isBusy()) return;
    pendingRef.current = true;
    setPending(true);
    setFailed(false);
    setMagicLinkSent(false);
    try {
      const { portalProviderAuthClient } = await import(
        "@/lib/portal-auth-providers"
      );
      const result = await portalProviderAuthClient.signIn.magicLink({
        email,
        callbackURL: search.invitationId
          ? routes.portalInvite.build({ id: search.invitationId })
          : returnTo,
        fetchOptions: search.invitationId
          ? { headers: { "x-taskdesk-invitation-id": search.invitationId } }
          : undefined,
      });
      if (result.error) {
        fail(result.error);
        return;
      }
      setMagicLinkSent(true);
    } catch {
      fail();
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  async function submitEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isBusy()) return;
    pendingRef.current = true;
    setPending(true);
    setFailed(false);
    try {
      const response = await fetch("/api/portal/sign-in/home-realm", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email,
          ...(search.invitationId ? { invitationId: search.invitationId } : {}),
        }),
      });
      if (response.ok) {
        const result: unknown = await response.json();
        if (
          typeof result === "object" &&
          result !== null &&
          "next" in result &&
          result.next === "sso"
        ) {
          storeEmail(null);
          setEmail("");
          window.location.assign("/api/portal/sign-in/home-realm/start");
          return;
        }
      }
    } catch {
      // Discovery is optional. Continue through the existing local method on network failure.
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
    storeEmail(email);
    setPassword("");
    const methods = authMethods.data ?? (await authMethods.refetch()).data;
    if (methods?.password) updateStage("password");
    else if (!methods?.emailOtp && !methods?.magicLink) fail();
  }

  const title =
    stage === "factor"
      ? t("auth:twoFactor.title")
      : stage === "otp"
        ? t("auth:verifyOtp.title")
        : t("auth:signIn.title");
  const subtitle =
    stage === "factor"
      ? t("auth:twoFactor.subtitle")
      : stage === "otp"
        ? t("auth:verifyOtp.subtitle")
        : search.invitationId
          ? t("auth:signIn.invitationSubtitle")
          : t("auth:signIn.subtitle");
  // Email code and magic link sit under an "or" divider, only while the portal enables them.
  const alternatives =
    authMethods.data?.emailOtp || authMethods.data?.magicLink ? (
      <>
        <div className="flex items-center gap-3 text-muted-foreground text-xs">
          <Separator className="flex-1" />
          {t("auth:forms.or")}
          <Separator className="flex-1" />
        </div>
        {authMethods.data.emailOtp ? (
          <Button
            className="w-full tabular-nums"
            type="button"
            variant="outline"
            loading={resending}
            disabled={pending || resending || !normalizedEmail || coolingDown}
            onClick={() => void sendEmailOtp()}
          >
            {t("auth:signInForm.sendEmailCode")}
            {coolingDown && ` (${resendCooldown}s)`}
          </Button>
        ) : null}
        {authMethods.data.magicLink ? (
          <Button
            className="w-full"
            type="button"
            variant="outline"
            disabled={pending || resending || !email.trim()}
            onClick={() => void sendMagicLink()}
          >
            {t("auth:signInForm.sendMagicLink")}
          </Button>
        ) : null}
      </>
    ) : null;

  return (
    <main className="flex min-h-svh w-full flex-col items-center bg-background px-4 py-6 sm:py-10">
      <div className="my-auto w-full max-w-sm space-y-6">
        {/* Not the staff Logo: it links to the agent Dashboard. */}
        <div className="flex justify-center">
          {showCustomLogo ? (
            <img
              src={customLogoUrl ?? undefined}
              alt="TaskDesk"
              className="h-7 w-auto max-w-[180px] object-contain"
              onError={() => setCustomLogoFailedUrl(customLogoUrl)}
            />
          ) : (
            <>
              <img
                src="/logo-dark.svg"
                alt="TaskDesk"
                className="h-6 w-auto dark:hidden"
              />
              <img
                src="/logo-light.svg"
                alt="TaskDesk"
                className="hidden h-6 w-auto dark:block"
              />
            </>
          )}
        </div>
        <Card className="w-full">
          <CardHeader className="pb-3">
            <CardTitle
              className="text-lg"
              render={(props) => <h1 {...props} />}
            >
              {title}
            </CardTitle>
            <CardDescription>{subtitle}</CardDescription>
          </CardHeader>
          <CardContent className="pt-0">
            {failed ? (
              <Alert variant="error" className="mb-4">
                <AlertDescription>
                  {refusalKey
                    ? t(refusalKey)
                    : stage === "factor"
                      ? t("auth:twoFactor.error")
                      : t("auth:signInForm.failedSignIn")}
                </AlertDescription>
              </Alert>
            ) : null}
            {magicLinkSent ? (
              <Alert variant="success" className="mb-4">
                <AlertDescription>
                  {t("auth:signInForm.magicLinkSent")}
                </AlertDescription>
              </Alert>
            ) : null}
            {stage === "otp" && otpResent ? (
              <Alert variant="success" role="status" className="mb-4">
                <AlertDescription>
                  {t("auth:verifyOtp.toast.resendSuccess")}
                </AlertDescription>
              </Alert>
            ) : null}
            {stage === "email" ? (
              <form className="space-y-4" onSubmit={submitEmail}>
                <label
                  className="block space-y-2 text-sm font-medium"
                  htmlFor="portal-email"
                >
                  {t("auth:forms.email")}
                  <Input
                    id="portal-email"
                    type="email"
                    autoComplete="email"
                    placeholder={t("auth:forms.emailPlaceholder")}
                    value={email}
                    disabled={pending || resending}
                    onChange={(event) => setEmail(event.target.value)}
                    required
                  />
                </label>
                <Button
                  className="w-full"
                  type="submit"
                  disabled={pending || resending}
                >
                  {pending
                    ? t("auth:signInForm.signingIn")
                    : t("auth:signInForm.signIn")}
                </Button>
                {alternatives}
              </form>
            ) : null}
            {stage === "password" ? (
              !authMethods.isError &&
              (authMethods.isPending ||
                (placeholderVisible && authMethods.data?.password)) ? (
                <LoadingStatus
                  visible={placeholderVisible}
                  label={t("auth:signInForm.signingIn")}
                >
                  <div>
                    <Skeleton className="h-10 w-full" />
                  </div>
                </LoadingStatus>
              ) : authMethods.data?.password ? (
                <form className="space-y-4" onSubmit={submitPassword}>
                  {/* Shown as wrapping text, not a read-only input, so a long address is never cut off. */}
                  <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/40 py-1 pr-1 pl-3 text-sm">
                    <output
                      id="portal-email-readonly"
                      aria-label={t("auth:forms.email")}
                      className="min-w-0 break-all"
                    >
                      {email}
                    </output>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={pending || resending}
                      onClick={() => {
                        if (isBusy()) return;
                        updateStage("email");
                      }}
                    >
                      {t("auth:verifyOtp.changeEmail")}
                    </Button>
                  </div>
                  {/* Link last in the DOM, so Tab goes Password then Forgot; the grid shows it beside the label. */}
                  <div className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1">
                    <label
                      className="font-medium text-sm"
                      htmlFor="portal-password"
                    >
                      {t("auth:forms.password")}
                    </label>
                    <Input
                      id="portal-password"
                      className="col-span-2"
                      type="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      required
                    />
                    <Button
                      variant="link"
                      size="xs"
                      render={<a href="/forgot-password" />}
                      className="col-start-2 row-start-1"
                    >
                      {t("auth:passwordRecovery.forgot")}
                    </Button>
                  </div>
                  <Button
                    className="w-full"
                    type="submit"
                    disabled={pending || resending}
                  >
                    {pending
                      ? t("auth:signInForm.signingIn")
                      : t("auth:signInForm.signIn")}
                  </Button>
                  {alternatives}
                </form>
              ) : null
            ) : null}
            {stage === "otp" ? (
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitEmailOtp(code);
                }}
              >
                <div className="space-y-2">
                  <Label htmlFor="portal-email-otp">
                    {t("auth:forms.verificationCode")}
                  </Label>
                  <SegmentedOtpInput
                    className="justify-center"
                    disabled={pending || resending}
                    id="portal-email-otp"
                    onComplete={(otp) => void submitEmailOtp(otp)}
                    onChange={setCode}
                    value={code}
                  />
                </div>
                <Button
                  className="w-full"
                  type="submit"
                  disabled={pending || resending || code.trim().length < 6}
                >
                  {pending
                    ? t("auth:twoFactor.verifying")
                    : t("auth:twoFactor.verify")}
                </Button>
                {authMethods.data?.emailOtp && (
                  <Button
                    type="button"
                    variant="ghost"
                    className="w-full tabular-nums"
                    loading={resending}
                    disabled={pending || resending || coolingDown}
                    onClick={() => void sendEmailOtp()}
                  >
                    {t("auth:verifyOtp.resend")}
                    {coolingDown && ` (${resendCooldown}s)`}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="link"
                  className="w-full"
                  disabled={pending || resending}
                  onClick={() => updateStage("email")}
                >
                  {t("auth:verifyOtp.changeEmail")}
                </Button>
              </form>
            ) : null}
            {stage === "factor" ? (
              <form className="space-y-4" onSubmit={submitFactor}>
                <label
                  className="block space-y-2 text-sm font-medium"
                  htmlFor="portal-factor-code"
                >
                  {factor === "backup"
                    ? t("auth:twoFactor.backupCode")
                    : t("auth:twoFactor.authenticatorCode")}
                  <Input
                    id="portal-factor-code"
                    autoComplete="one-time-code"
                    inputMode={factor === "backup" ? "text" : "numeric"}
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                    required
                  />
                </label>
                <Button
                  className="w-full"
                  type="submit"
                  disabled={pending || code.trim().length < 6}
                >
                  {pending
                    ? t("auth:twoFactor.verifying")
                    : t("auth:twoFactor.verify")}
                </Button>
                <Button
                  type="button"
                  variant="link"
                  className="w-full"
                  onClick={() =>
                    updateStage(
                      "factor",
                      factor === "backup" ? "totp" : "backup",
                    )
                  }
                >
                  {factor === "backup"
                    ? t("auth:twoFactor.useAuthenticatorCode")
                    : t("auth:twoFactor.useBackupCode")}
                </Button>
              </form>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </main>
  );
}
