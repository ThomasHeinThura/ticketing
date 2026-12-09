import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Frame,
  Input,
  Label,
  Skeleton,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
} from "@taskdesk/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getMcpOAuthSettings,
  listMcpOAuthGrants,
  type McpOAuthSettings,
  patchMcpOAuthSettings,
  revokeAllMcpOAuthGrants,
} from "@/fetchers/god-mode/mcp-oauth";
import { formatDateTime } from "@/lib/format";
import { HttpError } from "@/lib/http-error";
import { toast } from "@/lib/toast";

const settingsKey = ["god-mode", "mcp-oauth", "settings"] as const;
const grantsKey = ["god-mode", "mcp-oauth", "grants"] as const;

/** Stored in seconds; shown in the unit an administrator thinks in. */
const UNITS = {
  accessTtlSec: 60,
  refreshIdleSec: 86_400,
  absoluteSec: 86_400,
} as const;
type CapKey = keyof typeof UNITS;
const CAP_KEYS = Object.keys(UNITS) as CapKey[];

type Draft = {
  origins: string;
  dcrHosts: string;
  caps: Record<CapKey, string>;
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

function isValidPublicDnsSuffix(host: string): boolean {
  if (host.length === 0 || host.length > 253 || IPV4_LITERAL.test(host)) {
    return false;
  }
  const labels = host.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1] ?? "";
  if (!/^[a-z]{2,63}$/u.test(tld)) return false;
  return labels.every((label) => DNS_LABEL.test(label));
}

function isValidDcrHostPattern(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 253) return false;
  if (LOOPBACK_HOSTS.has(trimmed)) return true;
  if (/[\s/?#@:[\]]/u.test(trimmed)) return false;
  if (trimmed.startsWith("*.")) return isValidPublicDnsSuffix(trimmed.slice(2));
  return isValidPublicDnsSuffix(trimmed);
}

/** The API stores whole seconds, so a cap need not be a whole unit; show two decimals. */
function displayCap(seconds: number, key: CapKey): string {
  return String(Math.round((seconds / UNITS[key]) * 100) / 100);
}

function toDraft(settings: McpOAuthSettings): Draft {
  return {
    origins: settings.allowedOrigins.join("\n"),
    dcrHosts: settings.dcrAllowedHosts.join("\n"),
    caps: {
      accessTtlSec: displayCap(settings.accessTtlSec, "accessTtlSec"),
      refreshIdleSec: displayCap(settings.refreshIdleSec, "refreshIdleSec"),
      absoluteSec: displayCap(settings.absoluteSec, "absoluteSec"),
    },
  };
}

function parseOrigins(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * `null` when the field is not a whole number between 1 and its maximum. A field the admin
 * has not touched keeps its stored seconds, even when that is not a whole unit.
 */
function parseCap(
  value: string,
  key: CapKey,
  settings: McpOAuthSettings,
): number | null {
  if (value === displayCap(settings[key], key)) return settings[key];
  const number = Number(value);
  const seconds = number * UNITS[key];
  return Number.isInteger(number) &&
    number >= 1 &&
    seconds <= settings.maxima[key]
    ? seconds
    : null;
}

export function McpConnectors() {
  const { t } = useTranslation("godModeMcpUsage");
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({
    queryKey: settingsKey,
    queryFn: getMcpOAuthSettings,
    retry: false,
  });
  const grantsQuery = useQuery({
    queryKey: grantsKey,
    queryFn: listMcpOAuthGrants,
    retry: false,
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirm, setConfirm] = useState<"disable" | "revokeAll" | null>(null);

  const baseline = useRef<string | null>(null);
  useEffect(() => {
    const data = settingsQuery.data;
    if (!data) return;
    const next = toDraft(data);
    const previous = baseline.current;
    baseline.current = JSON.stringify(next);
    // A refetch (the switch, a revoke) must not discard edits the admin has not saved.
    setDraft((current) =>
      current === null || JSON.stringify(current) === previous ? next : current,
    );
  }, [settingsQuery.data]);

  const refresh = async () => {
    await queryClient.invalidateQueries({
      queryKey: ["god-mode", "mcp-oauth"],
    });
  };
  const save = useMutation({
    mutationFn: patchMcpOAuthSettings,
    onSuccess: async (saved, variables) => {
      toast.success(t("connectors.saved"));
      // The limits form takes the server's normalised values, so it is not left dirty. The
      // switch sends only `enabled` and must keep unsaved edits.
      if (
        variables.allowedOrigins !== undefined ||
        variables.dcrAllowedHosts !== undefined
      ) {
        const next = toDraft(saved);
        baseline.current = JSON.stringify(next);
        setDraft(next);
      }
      await refresh();
    },
    onError: (error) =>
      toast.error(
        error instanceof HttpError && error.status === 422
          ? t("connectors.rejected")
          : t("connectors.saveFailed"),
      ),
  });
  const revokeAll = useMutation({
    mutationFn: revokeAllMcpOAuthGrants,
    onSuccess: async () => {
      toast.success(t("connectors.revoked"));
      setConfirm(null);
      await refresh();
    },
    onError: () => toast.error(t("connectors.revokeFailed")),
  });

  if (settingsQuery.isError)
    return (
      <Alert variant="error">
        <AlertTitle>{t("connectors.loadErrorTitle")}</AlertTitle>
        <AlertDescription>
          {t("connectors.loadErrorDescription")}
        </AlertDescription>
      </Alert>
    );
  const settings = settingsQuery.data;
  if (!settings || !draft) return <Skeleton className="h-64 w-full" />;

  const caps = CAP_KEYS.map((key) => ({
    key,
    seconds: parseCap(draft.caps[key], key, settings),
  }));
  const capsValid = caps.every((cap) => cap.seconds !== null);
  const origins = parseOrigins(draft.origins);
  const originsValid = origins.every((origin) => {
    try {
      const url = new URL(origin);
      return url.protocol === "https:" && url.origin === origin;
    } catch {
      return false;
    }
  });
  const dcrHosts = parseOrigins(draft.dcrHosts);
  const dcrHostsValid = dcrHosts.every(isValidDcrHostPattern);
  const dirty = JSON.stringify(toDraft(settings)) !== JSON.stringify(draft);
  const grants = grantsQuery.data ?? [];
  const mcpServerUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/mcp`
      : "/api/mcp";

  return (
    <div className="min-w-0 space-y-6">
      <Card>
        <CardHeader>
          <CardTitle render={(props) => <h2 {...props} />}>
            {t("connectors.title")}
          </CardTitle>
          <CardDescription>{t("connectors.description")}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-start gap-3">
            <Switch
              id="mcp-remote-enabled"
              checked={settings.enabled}
              disabled={
                save.isPending ||
                (!settings.enabled && !settings.featureMcpEnabled)
              }
              onCheckedChange={(checked) => {
                if (checked) save.mutate({ enabled: true });
                else setConfirm("disable");
              }}
            />
            <div className="space-y-1">
              <Label htmlFor="mcp-remote-enabled">
                {t("connectors.enabled.label")}
              </Label>
              <p className="text-muted-foreground text-xs">
                {t("connectors.enabled.help")}
              </p>
            </div>
          </div>
          {settings.featureMcpEnabled ? null : (
            <Alert variant="info">
              <AlertTitle>{t("connectors.featureOffTitle")}</AlertTitle>
              <AlertDescription>
                {t("connectors.featureOffDescription")}
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      {settings.enabled ? (
        <Card>
          <CardHeader>
            <CardTitle render={(props) => <h2 {...props} />}>
              {t("connectors.guide.title")}
            </CardTitle>
            <CardDescription>
              {t("connectors.guide.description")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="mcp-server-url-copy">
                {t("connectors.guide.urlLabel")}
              </Label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input id="mcp-server-url-copy" readOnly value={mcpServerUrl} />
                <Button
                  type="button"
                  variant="outline"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(mcpServerUrl);
                      toast.success(t("connectors.guide.copied"));
                    } catch {
                      toast.error(t("connectors.guide.copyFailed"));
                    }
                  }}
                >
                  {t("connectors.guide.copy")}
                </Button>
              </div>
            </div>
            <ul className="space-y-2 text-muted-foreground text-sm">
              <li>
                <span className="font-medium text-foreground">
                  {t("connectors.guide.clients.chatgptLabel")}
                </span>{" "}
                {t("connectors.guide.clients.chatgptSteps")}
              </li>
              <li>
                <span className="font-medium text-foreground">
                  {t("connectors.guide.clients.perplexityLabel")}
                </span>{" "}
                {t("connectors.guide.clients.perplexitySteps")}
              </li>
              <li>
                <span className="font-medium text-foreground">
                  {t("connectors.guide.clients.claudeLabel")}
                </span>{" "}
                {t("connectors.guide.clients.claudeSteps")}
              </li>
              <li>
                <span className="font-medium text-foreground">
                  {t("connectors.guide.clients.copilotLabel")}
                </span>{" "}
                {t("connectors.guide.clients.copilotSteps")}
              </li>
              <li>
                <span className="font-medium text-foreground">
                  {t("connectors.guide.clients.cliLabel")}
                </span>{" "}
                {t("connectors.guide.clients.cliSteps")}
              </li>
            </ul>
            <p className="text-muted-foreground text-xs">
              {t("connectors.guide.note")}
            </p>
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle render={(props) => <h2 {...props} />}>
            {t("connectors.limits.title")}
          </CardTitle>
          <CardDescription>
            {t("connectors.limits.description")}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            noValidate
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (
                !dirty ||
                !capsValid ||
                !originsValid ||
                !dcrHostsValid ||
                save.isPending
              )
                return;
              save.mutate({
                allowedOrigins: origins,
                dcrAllowedHosts: dcrHosts,
                accessTtlSec: caps[0]?.seconds ?? undefined,
                refreshIdleSec: caps[1]?.seconds ?? undefined,
                absoluteSec: caps[2]?.seconds ?? undefined,
              });
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="mcp-allowed-origins">
                {t("connectors.origins.label")}
              </Label>
              <Textarea
                id="mcp-allowed-origins"
                rows={3}
                value={draft.origins}
                disabled={save.isPending}
                aria-invalid={!originsValid}
                onChange={(event) =>
                  setDraft({ ...draft, origins: event.target.value })
                }
              />
              <p
                className={
                  originsValid
                    ? "text-muted-foreground text-xs"
                    : "text-destructive-foreground text-xs"
                }
              >
                {originsValid
                  ? t("connectors.origins.help")
                  : t("connectors.origins.invalid")}
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="mcp-dcr-allowed-hosts">
                {t("connectors.dcrHosts.label")}
              </Label>
              <Textarea
                id="mcp-dcr-allowed-hosts"
                rows={4}
                value={draft.dcrHosts}
                disabled={save.isPending}
                aria-invalid={!dcrHostsValid}
                onChange={(event) =>
                  setDraft({ ...draft, dcrHosts: event.target.value })
                }
              />
              <p
                className={
                  dcrHostsValid
                    ? "text-muted-foreground text-xs"
                    : "text-destructive-foreground text-xs"
                }
              >
                {dcrHostsValid
                  ? t("connectors.dcrHosts.help")
                  : t("connectors.dcrHosts.invalid")}
              </p>
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              {CAP_KEYS.map((key) => {
                const invalid =
                  parseCap(draft.caps[key], key, settings) === null;
                return (
                  <div className="space-y-2" key={key}>
                    <Label htmlFor={`mcp-cap-${key}`}>
                      {t(`connectors.caps.${key}.label`)}
                    </Label>
                    <Input
                      id={`mcp-cap-${key}`}
                      type="number"
                      min={1}
                      max={settings.maxima[key] / UNITS[key]}
                      value={draft.caps[key]}
                      disabled={save.isPending}
                      aria-invalid={invalid}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          caps: { ...draft.caps, [key]: event.target.value },
                        })
                      }
                    />
                    <p
                      className={
                        invalid
                          ? "text-destructive-foreground text-xs"
                          : "text-muted-foreground text-xs"
                      }
                    >
                      {t(`connectors.caps.${key}.help`, {
                        max: settings.maxima[key] / UNITS[key],
                      })}
                    </p>
                  </div>
                );
              })}
            </div>
            <Button
              type="submit"
              disabled={
                !dirty ||
                !capsValid ||
                !originsValid ||
                !dcrHostsValid ||
                save.isPending
              }
            >
              {t("connectors.save")}
            </Button>
          </form>
        </CardContent>
      </Card>

      <section className="min-w-0 space-y-3" aria-labelledby="mcp-grants-title">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="mcp-grants-title" className="font-semibold text-base">
            {t("connectors.grants.title")}
          </h2>
          <Button
            variant="destructive"
            disabled={
              grantsQuery.isError || grants.length === 0 || revokeAll.isPending
            }
            onClick={() => setConfirm("revokeAll")}
          >
            {t("connectors.grants.revokeAll")}
          </Button>
        </div>
        {grantsQuery.isError ? (
          <Alert variant="error">
            <AlertTitle>{t("connectors.loadErrorTitle")}</AlertTitle>
            <AlertDescription>
              {t("connectors.loadErrorDescription")}
            </AlertDescription>
          </Alert>
        ) : grants.length === 0 ? (
          <Frame>
            <p className="p-8 text-center text-muted-foreground text-sm">
              {t("connectors.grants.empty")}
            </p>
          </Frame>
        ) : (
          <Frame className="min-w-0 overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("connectors.grants.client")}</TableHead>
                  <TableHead>{t("connectors.grants.person")}</TableHead>
                  <TableHead>{t("connectors.grants.connected")}</TableHead>
                  <TableHead>{t("connectors.grants.lastUsed")}</TableHead>
                  <TableHead>{t("connectors.grants.expires")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {grants.map((grant) => (
                  <TableRow key={grant.id}>
                    <TableCell className="font-medium">
                      {grant.clientName}
                    </TableCell>
                    <TableCell>
                      <div className="flex min-w-0 flex-col">
                        <span className="break-words">
                          {grant.personName ?? t("connectors.grants.unknown")}
                        </span>
                        {grant.personEmail ? (
                          <span className="break-all text-muted-foreground text-xs">
                            {grant.personEmail}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell>{formatDateTime(grant.createdAt)}</TableCell>
                    <TableCell>
                      {grant.lastUsedAt
                        ? formatDateTime(grant.lastUsedAt)
                        : t("connectors.grants.never")}
                    </TableCell>
                    <TableCell>
                      {formatDateTime(grant.absoluteExpiresAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Frame>
        )}
      </section>

      <AlertDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open && !save.isPending && !revokeAll.isPending)
            setConfirm(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm === "disable"
                ? t("connectors.confirmDisable.title")
                : t("connectors.confirmRevokeAll.title")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === "disable"
                ? t("connectors.confirmDisable.description")
                : t("connectors.confirmRevokeAll.description")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {t("common:actions.cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={save.isPending || revokeAll.isPending}
              onClick={() => {
                if (confirm === "disable")
                  save.mutate(
                    { enabled: false },
                    { onSettled: () => setConfirm(null) },
                  );
                else revokeAll.mutate();
              }}
            >
              {confirm === "disable"
                ? t("connectors.confirmDisable.action")
                : t("connectors.confirmRevokeAll.action")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
