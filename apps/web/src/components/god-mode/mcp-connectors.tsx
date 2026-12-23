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
  Badge,
  Button,
  CopyButton,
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
import { Link2, Plug, ShieldAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  GodModeRow,
  GodModeSection,
} from "@/components/god-mode/god-mode-surface";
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
      <GodModeSection title={t("connectors.title")}>
        <GodModeRow
          icon={Plug}
          tone="info"
          title={
            <Label htmlFor="mcp-remote-enabled">
              {t("connectors.enabled.label")}
            </Label>
          }
          tag={
            <Badge variant={settings.enabled ? "success" : "secondary"}>
              {settings.enabled ? t("enabled") : t("disabled")}
            </Badge>
          }
          description={
            <div className="space-y-1">
              <p>{t("connectors.description")}</p>
              <p>{t("connectors.enabled.help")}</p>
            </div>
          }
        >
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
        </GodModeRow>
        {settings.featureMcpEnabled ? null : (
          <div className="py-4">
            <Alert variant="info">
              <AlertTitle>{t("connectors.featureOffTitle")}</AlertTitle>
              <AlertDescription>
                {t("connectors.featureOffDescription")}
              </AlertDescription>
            </Alert>
          </div>
        )}
      </GodModeSection>

      {settings.enabled ? (
        <GodModeSection title={t("connectors.guide.title")}>
          <GodModeRow
            icon={Link2}
            tone="success"
            title={
              <Label htmlFor="mcp-server-url-copy">
                {t("connectors.guide.urlLabel")}
              </Label>
            }
            description={t("connectors.guide.description")}
          >
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
              <Input
                id="mcp-server-url-copy"
                className="w-full font-mono text-xs sm:w-72"
                readOnly
                value={mcpServerUrl}
              />
              <CopyButton
                copiedLabel={t("connectors.guide.copied")}
                label={t("connectors.guide.copy")}
                onCopied={() => toast.success(t("connectors.guide.copied"))}
                onError={() => toast.error(t("connectors.guide.copyFailed"))}
                size="default"
                value={mcpServerUrl}
              />
            </div>
          </GodModeRow>
          <div className="space-y-3 py-4">
            <ul className="space-y-2 text-sm text-muted-foreground">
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
            <p className="text-xs text-muted-foreground">
              {t("connectors.guide.note")}
            </p>
          </div>
        </GodModeSection>
      ) : null}

      <GodModeSection title={t("connectors.limits.title")}>
        <GodModeRow
          icon={ShieldAlert}
          tone="warning"
          title={t("connectors.limits.title")}
          description={t("connectors.limits.description")}
        />
        <form
          noValidate
          className="space-y-4 py-4"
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
                  ? "text-xs text-muted-foreground"
                  : "text-xs text-destructive-foreground"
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
                  ? "text-xs text-muted-foreground"
                  : "text-xs text-destructive-foreground"
              }
            >
              {dcrHostsValid
                ? t("connectors.dcrHosts.help")
                : t("connectors.dcrHosts.invalid")}
            </p>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            {CAP_KEYS.map((key) => {
              const invalid = parseCap(draft.caps[key], key, settings) === null;
              return (
                <div className="space-y-2" key={key}>
                  <Label htmlFor={`mcp-cap-${key}`}>
                    {t(`connectors.caps.${key}.label`)}
                  </Label>
                  <Input
                    id={`mcp-cap-${key}`}
                    className="tabular-nums"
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
                        ? "text-xs text-destructive-foreground"
                        : "text-xs text-muted-foreground"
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
      </GodModeSection>

      <GodModeSection
        headingId="mcp-grants-title"
        title={t("connectors.grants.title")}
        headerAction={
          <Button
            variant="destructive"
            size="sm"
            disabled={
              grantsQuery.isError || grants.length === 0 || revokeAll.isPending
            }
            onClick={() => setConfirm("revokeAll")}
          >
            {t("connectors.grants.revokeAll")}
          </Button>
        }
      >
        {grantsQuery.isError ? (
          <div className="py-4">
            <Alert variant="error">
              <AlertTitle>{t("connectors.loadErrorTitle")}</AlertTitle>
              <AlertDescription>
                {t("connectors.loadErrorDescription")}
              </AlertDescription>
            </Alert>
          </div>
        ) : grants.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {t("connectors.grants.empty")}
          </p>
        ) : (
          <div className="-mx-4 min-w-0 px-4 py-2 sm:-mx-5 sm:px-5">
            <Table
              scrollLabel={t("connectors.grants.title")}
              className="tabular-nums"
            >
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
                          <span className="break-all text-xs text-muted-foreground">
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
          </div>
        )}
      </GodModeSection>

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
