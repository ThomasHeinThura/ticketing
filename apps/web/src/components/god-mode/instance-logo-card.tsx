import { useMutation, useQueryClient } from "@tanstack/react-query";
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
} from "@taskdesk/ui";
import { ImageUp, RotateCcw } from "lucide-react";
import { type ChangeEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ACCEPTED_INSTANCE_LOGO_TYPES,
  deleteInstanceBrandingLogo,
  MAX_INSTANCE_LOGO_BYTES,
  uploadInstanceBrandingLogo,
} from "@/fetchers/god-mode/instance-branding";
import useGetConfig from "@/hooks/queries/config/use-get-config";
import type { HistoryTarget } from "@/hooks/queries/settings/use-settings-history";
import { toast } from "@/lib/toast";

const INSTANCE_SETTINGS_AUDIT = {
  targets: (): HistoryTarget[] => [
    {
      kind: "entity",
      type: "instance",
      id: "singleton",
      scope: { kind: "instance" },
    },
  ],
};

const ALLOWED_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export function InstanceLogoCard() {
  const { t } = useTranslation("godModeSettings");
  const queryClient = useQueryClient();
  const { data: config } = useGetConfig();
  const inputRef = useRef<HTMLInputElement>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const currentLogoUrl = config?.brandingLogoUrl ?? null;

  async function refreshBrandingQueries() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["config"] }),
      queryClient.invalidateQueries({ queryKey: ["public", "branding"] }),
    ]);
  }

  const upload = useMutation({
    meta: { audits: INSTANCE_SETTINGS_AUDIT },
    mutationFn: uploadInstanceBrandingLogo,
    onSuccess: async () => {
      setErrorMessage(null);
      await refreshBrandingQueries();
      toast.success(t("branding.uploadSuccess"));
    },
    onError: () => {
      setErrorMessage(t("branding.uploadError"));
    },
  });

  const reset = useMutation({
    meta: { audits: INSTANCE_SETTINGS_AUDIT },
    mutationFn: deleteInstanceBrandingLogo,
    onSuccess: async () => {
      setErrorMessage(null);
      await refreshBrandingQueries();
      toast.success(t("branding.resetSuccess"));
    },
    onError: () => {
      setErrorMessage(t("branding.resetError"));
    },
  });

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file) return;
    const normalizedType =
      file.type === "image/jpg" ? "image/jpeg" : file.type.toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(normalizedType)) {
      setErrorMessage(t("branding.invalidType"));
      return;
    }
    if (file.size === 0 || file.size > MAX_INSTANCE_LOGO_BYTES) {
      setErrorMessage(t("branding.tooLarge"));
      return;
    }
    setErrorMessage(null);
    upload.mutate(file);
  }

  const busy = upload.isPending || reset.isPending;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("branding.title")}</CardTitle>
        <CardDescription>{t("branding.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex h-14 min-w-[160px] items-center justify-center rounded-md border bg-muted/30 px-4 py-2">
            {currentLogoUrl ? (
              <img
                src={currentLogoUrl}
                alt={t("branding.previewAlt")}
                className="h-8 w-auto max-w-[180px] object-contain"
              />
            ) : (
              <>
                <img
                  src="/logo-dark.svg"
                  alt={t("branding.previewAlt")}
                  className="h-6 w-auto dark:hidden"
                />
                <img
                  src="/logo-light.svg"
                  alt={t("branding.previewAlt")}
                  className="hidden h-6 w-auto dark:block"
                />
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              ref={inputRef}
              type="file"
              accept={ACCEPTED_INSTANCE_LOGO_TYPES}
              className="hidden"
              onChange={handleFileChange}
              aria-label={t("branding.uploadButton")}
            />
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => inputRef.current?.click()}
            >
              <ImageUp className="size-4" aria-hidden="true" />
              {upload.isPending
                ? t("branding.uploading")
                : t("branding.uploadButton")}
            </Button>
            {currentLogoUrl ? (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => reset.mutate()}
              >
                <RotateCcw className="size-4" aria-hidden="true" />
                {reset.isPending
                  ? t("branding.resetting")
                  : t("branding.resetButton")}
              </Button>
            ) : null}
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{t("branding.hint")}</p>
        {errorMessage ? (
          <Alert variant="error">
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}
