import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  AlertAction,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  LoadingStatus,
  useDelayedPending,
} from "@taskdesk/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  confirmIdentityLink,
  getIdentityLinkIntent,
  getIdentityLinks,
  startIdentityLink,
} from "@/fetchers/identity-links";

const linksQueryKey = ["identity-links"] as const;

export function identityLinkAuthorizationUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid identity provider authorization URL");
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.hash
  )
    throw new Error("Invalid identity provider authorization URL");
  return url.href;
}

export function ConnectedAccountsPanel({
  intentId,
  onClearIntent,
}: {
  intentId?: string;
  onClearIntent: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [startFailed, setStartFailed] = useState(false);
  const [intentFailed, setIntentFailed] = useState(false);
  const [success, setSuccess] = useState<"linked" | "alreadyLinked" | null>(
    null,
  );
  const links = useQuery({
    queryKey: linksQueryKey,
    queryFn: getIdentityLinks,
    retry: false,
  });
  const placeholderVisible = useDelayedPending(links.isPending, {
    releaseNow:
      links.isSuccess &&
      (links.data === null || links.data.targets.length === 0),
  });
  const intent = useQuery({
    queryKey: ["identity-link-intent", intentId],
    queryFn: () => {
      if (!intentId) throw new Error("Missing identity link intent");
      return getIdentityLinkIntent(intentId);
    },
    enabled: Boolean(intentId),
    retry: false,
  });
  const intentPlaceholder = useDelayedPending(
    Boolean(intentId) && intent.isPending,
  );
  const start = useMutation({
    mutationFn: startIdentityLink,
    onSuccess: ({ authorizationUrl }) => {
      try {
        window.location.assign(identityLinkAuthorizationUrl(authorizationUrl));
      } catch {
        setStartFailed(true);
      }
    },
    onError: () => setStartFailed(true),
  });
  const confirm = useMutation({
    mutationFn: () => {
      if (!intentId) throw new Error("Missing identity link intent");
      return confirmIdentityLink(intentId);
    },
    onSuccess: async (result) => {
      setSuccess(result.alreadyLinked ? "alreadyLinked" : "linked");
      onClearIntent();
      await queryClient.invalidateQueries({ queryKey: linksQueryKey });
    },
    onError: () => setIntentFailed(true),
  });

  const handleClearIntent = () => {
    setIntentFailed(false);
    onClearIntent();
  };

  return (
    <Card>
      <CardContent className="space-y-4">
        <div className="space-y-1">
          <h2 className="text-base/6 font-semibold tracking-tight">
            {t("auth:accountSecurity.identityLinks.title")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t("auth:accountSecurity.identityLinks.description")}
          </p>
        </div>

        {success ? (
          <Alert>
            <AlertDescription>
              {t(`auth:accountSecurity.identityLinks.${success}`)}
            </AlertDescription>
          </Alert>
        ) : null}
        {startFailed ? (
          <Alert variant="error">
            <AlertDescription>
              {t("auth:accountSecurity.identityLinks.startError")}
            </AlertDescription>
          </Alert>
        ) : null}

        {!links.isError && (links.isPending || placeholderVisible) ? (
          <LoadingStatus
            visible={placeholderVisible}
            label={t("auth:accountSecurity.identityLinks.loading")}
          >
            <p>{t("auth:accountSecurity.identityLinks.loading")}</p>
          </LoadingStatus>
        ) : links.isError ? (
          <Alert variant="info">
            <AlertDescription>
              {t("auth:accountSecurity.identityLinks.loadError")}
            </AlertDescription>
            <AlertAction>
              <Button
                type="button"
                variant="outline"
                disabled={links.isFetching}
                aria-busy={links.isFetching}
                onClick={() => void links.refetch()}
              >
                {t("common:actions.tryAgain")}
              </Button>
            </AlertAction>
          </Alert>
        ) : links.data === null ? (
          <Alert variant="info">
            <AlertDescription>
              {t("auth:accountSecurity.identityLinks.passwordSession")}
            </AlertDescription>
          </Alert>
        ) : (
          <div className="space-y-4">
            <div>
              <p className="text-sm font-medium">
                {t("auth:accountSecurity.identityLinks.sourceLabel")}
              </p>
              <p className="text-sm text-muted-foreground">
                {links.data.source.displayName}
              </p>
            </div>
            <div className="space-y-3">
              <p className="text-sm font-medium">
                {t("auth:accountSecurity.identityLinks.availableTitle")}
              </p>
              {links.data.targets.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t("auth:accountSecurity.identityLinks.unavailable")}
                </p>
              ) : (
                links.data.targets.map((target) => (
                  <div
                    key={target.connectionId}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3"
                  >
                    <span className="text-sm font-medium">
                      {target.displayName}
                    </span>
                    {target.linked ? (
                      <Badge variant="secondary">
                        {t("auth:accountSecurity.identityLinks.linkedBadge")}
                      </Badge>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        disabled={start.isPending}
                        onClick={() => {
                          setStartFailed(false);
                          start.mutate(target.connectionId);
                        }}
                      >
                        {t("auth:accountSecurity.identityLinks.linkAction")}
                      </Button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </CardContent>

      <Dialog
        open={Boolean(intentId)}
        onOpenChange={(open) => {
          if (!open) handleClearIntent();
        }}
      >
        <DialogContent closeLabel={t("common:actions.close")}>
          <DialogHeader>
            <DialogTitle>
              {t("auth:accountSecurity.identityLinks.confirmTitle")}
            </DialogTitle>
            {!intent.isError &&
            !intentFailed &&
            (intent.isPending || (intentPlaceholder && intent.data)) ? (
              <DialogDescription
                style={{ visibility: intentPlaceholder ? "visible" : "hidden" }}
              >
                {t("auth:accountSecurity.identityLinks.loading")}
              </DialogDescription>
            ) : intent.isError || intentFailed ? (
              <DialogDescription>
                {t("auth:accountSecurity.identityLinks.intentError")}
              </DialogDescription>
            ) : intent.data ? (
              <DialogDescription>
                {t("auth:accountSecurity.identityLinks.confirmDescription", {
                  displayName:
                    intent.data.displayName ??
                    intent.data.accountLabel ??
                    intent.data.targetDisplayName,
                  accountLabel:
                    intent.data.accountLabel ??
                    intent.data.displayName ??
                    intent.data.targetDisplayName,
                  targetDisplayName: intent.data.targetDisplayName,
                  sourceDisplayName: intent.data.sourceDisplayName,
                })}
              </DialogDescription>
            ) : null}
          </DialogHeader>
          {!intentPlaceholder && intent.data ? (
            <p className="text-sm text-muted-foreground">
              {t("auth:accountSecurity.identityLinks.linkPermissionsNote")}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={handleClearIntent}
              disabled={confirm.isPending}
            >
              {t("auth:accountSecurity.identityLinks.cancel")}
            </Button>
            <Button
              type="button"
              disabled={
                !intent.data ||
                intent.isPending ||
                intentPlaceholder ||
                confirm.isPending
              }
              onClick={() => {
                setIntentFailed(false);
                confirm.mutate();
              }}
            >
              {confirm.isPending
                ? t("auth:accountSecurity.identityLinks.linking")
                : t("auth:accountSecurity.identityLinks.confirmButton")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
