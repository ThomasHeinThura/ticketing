import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Frame,
  FramePanel,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@taskdesk/ui";
import { Ban } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ConnectedApp } from "@/fetchers/mcp-oauth";
import useRevokeConnectedApp from "@/hooks/mutations/mcp-oauth/use-revoke-connected-app";
import { localizedAdminErrorMessage } from "@/lib/http-error";
import { toast } from "@/lib/toast";

function formatDate(value: string | null) {
  if (!value) return "-";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(new Date(value));
}

/** The caller's own remote MCP grants (clients they approved), each with a revoke action. */
export function ConnectedAppsTable({
  apps,
  isLoading,
}: {
  apps: ConnectedApp[];
  isLoading: boolean;
}) {
  const { t } = useTranslation();
  const { mutateAsync: revoke } = useRevokeConnectedApp();
  const [pending, setPending] = useState<ConnectedApp | null>(null);
  const [revoking, setRevoking] = useState(false);

  const handleRevoke = async () => {
    if (!pending) return;
    setRevoking(true);
    try {
      await revoke(pending.id);
      toast.success(t("settings:connectedApps.toastRevoked"));
      setPending(null);
    } catch (error) {
      toast.error(
        localizedAdminErrorMessage(
          error,
          t,
          t("settings:connectedApps.toastRevokeError"),
        ),
        { error },
      );
    } finally {
      setRevoking(false);
    }
  };

  if (isLoading || apps.length === 0) {
    return (
      <Frame>
        <FramePanel className="p-8">
          <p className="text-sm text-muted-foreground text-center">
            {isLoading
              ? t("settings:connectedApps.loading")
              : t("settings:connectedApps.empty")}
          </p>
        </FramePanel>
      </Frame>
    );
  }

  return (
    <>
      <Frame>
        <Table scrollLabel={t("settings:connectedApps.cardTitle")}>
          <TableHeader>
            <TableRow>
              <TableHead>{t("settings:connectedApps.columnApp")}</TableHead>
              <TableHead>{t("settings:connectedApps.columnAccess")}</TableHead>
              <TableHead>
                {t("settings:connectedApps.columnLastUsed")}
              </TableHead>
              <TableHead>{t("settings:connectedApps.columnCreated")}</TableHead>
              <TableHead className="w-[90px] min-w-[90px] text-right">
                {t("settings:connectedApps.columnActions")}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {apps.map((app) => {
              const writes = app.capabilities.some(
                (name) => !name.endsWith(":read"),
              );
              return (
                <TableRow key={app.id}>
                  <TableCell className="font-medium">
                    <span className="break-words">{app.clientName}</span>
                  </TableCell>
                  <TableCell>
                    <Badge variant={writes ? "warning" : "outline"}>
                      {writes
                        ? t("settings:connectedApps.accessReadWrite")
                        : t("settings:connectedApps.accessReadOnly")}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {app.lastUsedAt
                      ? formatDate(app.lastUsedAt)
                      : t("settings:connectedApps.neverUsed")}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {formatDate(app.createdAt)}
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 text-destructive hover:text-destructive"
                      onClick={() => setPending(app)}
                      aria-label={t("settings:connectedApps.revokeAria", {
                        name: app.clientName,
                      })}
                    >
                      <Ban className="h-4 w-4" />
                    </Button>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </Frame>

      <AlertDialog
        open={Boolean(pending)}
        onOpenChange={(open) => {
          if (!open && !revoking) setPending(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings:connectedApps.revokeConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings:connectedApps.revokeConfirmDescription", {
                name: pending?.clientName ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              {t("common:actions.cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={handleRevoke}
              disabled={revoking}
            >
              {revoking
                ? t("settings:connectedApps.revoking")
                : t("settings:connectedApps.revoke")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
