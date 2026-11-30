import { useQuery } from "@tanstack/react-query";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardDescription,
  CardFooter,
  CardHeader,
  CardPanel,
  CardTitle,
  Label,
  Spinner,
  Switch,
} from "@taskdesk/ui";
import { Plug } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FailureAlert,
  StepUpFields,
} from "@/components/god-mode/step-up-fields";
import { translatedCapabilityDescription } from "@/components/settings/roles/capability-model";
import { decideMcpConsent, getMcpConsent } from "@/fetchers/mcp-oauth";
import useSignOut from "@/hooks/mutations/use-sign-out";
import { useStepUpAction } from "@/hooks/use-step-up-action";
import { HttpError } from "@/lib/http-error";

/**
 * The remote MCP consent screen. It offers only what the server says the signed-in person
 * holds now; read access is the default and write access is an opt-in switch that needs a
 * fresh proof bound to this client and exactly the capabilities listed.
 */
export function McpConsentScreen({ requestId }: { requestId: string }) {
  const { t } = useTranslation();
  const switchId = useId();
  const signOut = useSignOut();
  const stepUp = useStepUpAction();
  const [allowWrites, setAllowWrites] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const consent = useQuery({
    queryKey: ["mcp-oauth-consent", requestId],
    queryFn: () => getMcpConsent(requestId),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

  if (consent.isPending)
    return (
      <div className="flex justify-center p-12">
        <Spinner aria-label={t("common:empty.loading")} />
      </div>
    );

  if (consent.isError || !consent.data) {
    const status =
      consent.error instanceof HttpError ? consent.error.status : null;
    return (
      <ConsentFrame>
        <Alert variant="error" role="alert">
          <AlertTitle>{t("settings:mcpConsent.unavailableTitle")}</AlertTitle>
          <AlertDescription>
            {status === 403
              ? t("settings:mcpConsent.wrongAccount")
              : t("settings:mcpConsent.expired")}
          </AlertDescription>
          {status === 403 ? (
            <AlertAction>
              <Button
                variant="outline"
                size="sm"
                onClick={() => signOut.mutate()}
              >
                {t("settings:mcpConsent.signOut")}
              </Button>
            </AlertAction>
          ) : null}
        </Alert>
      </ConsentFrame>
    );
  }

  const data = consent.data;
  const writes = data.offeredCapabilities.filter(
    (name) => !data.defaultCapabilities.includes(name),
  );
  const granted = allowWrites
    ? data.offeredCapabilities
    : data.defaultCapabilities;
  const needsProof = allowWrites && writes.length > 0;
  const canApprove =
    granted.length > 0 && !busy && (!needsProof || stepUp.canRun);

  const go = (redirectTo: string) => window.location.assign(redirectTo);

  async function approve() {
    setFailed(false);
    if (needsProof) {
      setBusy(true);
      try {
        const result = await stepUp.run(
          {
            operation: "mcp_oauth_write_consent",
            clientId: data.clientId,
            capabilities: granted,
          },
          (token) =>
            decideMcpConsent(
              requestId,
              { decision: "approve", capabilities: granted },
              token,
            ),
        );
        if (result.ok) go(result.value);
      } finally {
        setBusy(false);
      }
      return;
    }
    setBusy(true);
    try {
      go(
        await decideMcpConsent(requestId, {
          decision: "approve",
          capabilities: granted,
        }),
      );
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  async function deny() {
    setFailed(false);
    setBusy(true);
    try {
      go(
        await decideMcpConsent(requestId, {
          decision: "deny",
          capabilities: [],
        }),
      );
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConsentFrame>
      <Card>
        <CardHeader>
          <CardTitle className="inline-flex items-center gap-2 text-base">
            <Plug className="size-4" />
            {t("settings:mcpConsent.title", { name: data.clientName })}
          </CardTitle>
          <CardDescription>
            {t("settings:mcpConsent.description", {
              host: data.redirectHost,
            })}
          </CardDescription>
        </CardHeader>
        <CardPanel className="space-y-6">
          <p className="text-sm text-muted-foreground">
            {t("settings:mcpConsent.signedInAs", {
              name: data.signedInAs.name,
              email: data.signedInAs.email,
            })}{" "}
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0"
              onClick={() => signOut.mutate()}
            >
              {t("settings:mcpConsent.notYou")}
            </Button>
          </p>

          <div className="space-y-2">
            <p className="text-sm font-medium">
              {t("settings:mcpConsent.readHeading")}
            </p>
            <p className="text-xs text-muted-foreground">
              {t("settings:mcpConsent.readHelp")}
            </p>
            <ul className="flex flex-wrap gap-1">
              {data.defaultCapabilities.map((name) => (
                <li key={name}>
                  <Badge
                    variant="outline"
                    title={translatedCapabilityDescription(name, t)}
                  >
                    {name}
                  </Badge>
                </li>
              ))}
            </ul>
          </div>

          {data.writeRequiresStepUp && writes.length > 0 ? (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-4 rounded-md border p-3">
                <div className="space-y-0.5">
                  <Label htmlFor={switchId} className="text-sm font-medium">
                    {t("settings:mcpConsent.writeLabel")}
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    {t("settings:mcpConsent.writeHelp")}
                  </p>
                </div>
                <Switch
                  id={switchId}
                  checked={allowWrites}
                  disabled={busy}
                  onCheckedChange={setAllowWrites}
                />
              </div>
              {allowWrites ? (
                <>
                  <ul className="flex flex-wrap gap-1">
                    {writes.map((name) => (
                      <li key={name}>
                        <Badge
                          variant="warning"
                          title={translatedCapabilityDescription(name, t)}
                        >
                          {name}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                  <StepUpFields action={stepUp} idPrefix="mcp-consent" />
                  <FailureAlert
                    failure={stepUp.failure}
                    title={t("settings:mcpConsent.stepUpFailed")}
                  />
                </>
              ) : null}
            </div>
          ) : null}

          {data.defaultCapabilities.length === 0 ? (
            <Alert variant="warning">
              <AlertDescription>
                {t("settings:mcpConsent.nothingToOffer")}
              </AlertDescription>
            </Alert>
          ) : null}

          {failed ? (
            <Alert variant="error" role="alert">
              <AlertDescription>
                {t("settings:mcpConsent.failed")}
              </AlertDescription>
            </Alert>
          ) : null}
        </CardPanel>
        <CardFooter className="justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void deny()}>
            {t("settings:mcpConsent.deny")}
          </Button>
          <Button disabled={!canApprove} onClick={() => void approve()}>
            {t("settings:mcpConsent.approve")}
          </Button>
        </CardFooter>
      </Card>
    </ConsentFrame>
  );
}

function ConsentFrame({ children }: { children: React.ReactNode }) {
  return (
    <div className="mx-auto max-w-xl space-y-6 p-4 sm:p-8">{children}</div>
  );
}
