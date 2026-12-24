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
  Button,
} from "@taskdesk/ui";
import { useTranslation } from "react-i18next";

/**
 * Confirms clearing every notification. It reads the deferred `notifications` namespace, so the
 * dropdown renders it only inside a `NamespaceBoundary` (`WORK_ROUTE_GATED_SURFACES`).
 */
export default function NotificationClearDialog({
  open,
  onOpenChange,
  onConfirm,
  filter = "all",
  isPending = false,
  error = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  filter?: "all" | "read";
  isPending?: boolean;
  error?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!isPending) onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t(
              filter === "read"
                ? "notifications:clearReadDialogTitle"
                : "notifications:clearDialogTitle",
            )}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t(
              filter === "read"
                ? "notifications:clearReadDialogDescription"
                : "notifications:clearDialogDescription",
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error ? (
          <Alert variant="error">
            <AlertDescription>{t("notifications:clearError")}</AlertDescription>
          </Alert>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose
            render={<Button variant="outline" size="sm" disabled={isPending} />}
          >
            {t("common:actions.cancel")}
          </AlertDialogClose>
          <Button
            variant="destructive"
            size="sm"
            disabled={isPending}
            onClick={onConfirm}
          >
            {t(
              filter === "read"
                ? "navigation:inbox.clearRead"
                : "common:actions.clearAll",
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
