import { createFileRoute } from "@tanstack/react-router";
import {
  Alert,
  AlertAction,
  AlertTitle,
  Button,
  Card,
  CardAction,
  CardDescription,
  CardFrame,
  CardHeader,
  CardPanel,
  CardTitle,
} from "@taskdesk/ui";
import { KeyRound, Plug, Plus } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useTranslation } from "react-i18next";
import PageTitle from "@/components/page-title";
import { ApiKeyCreatedModal } from "@/components/settings/api-key-created-modal";
import { ApiKeyTable } from "@/components/settings/api-key-table";
import { ConnectedAppsTable } from "@/components/settings/connected-apps-table";
import { CreateApiKeyDialog } from "@/components/settings/create-api-key-dialog";
import { ServiceKeysCard } from "@/components/settings/service-keys-card";
import useGetApiKeys from "@/hooks/queries/use-get-api-keys";
import useGetConnectedApps from "@/hooks/queries/use-get-connected-apps";
import type { CreateApiKeyResponse } from "@/types/api-key";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/account/developer",
)({
  component: RouteComponent,
});

function RouteComponent() {
  const { t } = useTranslation();
  const { data: apiKeys = [], isLoading, isError, refetch } = useGetApiKeys();
  const connectedApps = useGetConnectedApps();
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [createdKey, setCreatedKey] = useState<{
    key: string;
    name: string;
  } | null>(null);

  const handleCreateSuccess = (data: CreateApiKeyResponse) => {
    setCreatedKey({
      key: data.key,
      name: data.name || t("settings:developerPage.unnamedKey"),
    });
  };

  const handleCreatedModalClose = () => {
    setCreatedKey(null);
  };

  return (
    <>
      <PageTitle title={t("settings:developerPage.pageTitle")} />
      <div className="w-full max-w-[960px] space-y-6">
        <div className="space-y-1.5">
          <h1 className="text-xl/7 font-semibold tracking-tight">
            {t("settings:developerPage.title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("settings:developerPage.subtitle")}
          </p>
        </div>

        <CardFrame>
          <Card className="!rounded-none !border-t-0">
            <CardHeader>
              <CardTitle className="inline-flex items-center gap-2 text-base">
                <KeyRound className="size-4" />
                {t("settings:developerPage.apiKeysCardTitle")}
              </CardTitle>
              <CardDescription>
                {t("settings:developerPage.apiKeysCardDescription")}
              </CardDescription>
              <CardAction>
                <Button
                  onClick={() => setCreateDialogOpen(true)}
                  className="gap-2"
                >
                  <Plus className="size-4" />
                  {t("settings:developerPage.createApiKey")}
                </Button>
              </CardAction>
            </CardHeader>
          </Card>

          <Card className="!rounded-none">
            <CardPanel>
              {isError ? (
                <Alert variant="error" role="alert">
                  <AlertTitle>
                    {t("settings:instanceApiKeys.loadError")}
                  </AlertTitle>
                  <AlertAction>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void refetch()}
                    >
                      {t("common:actions.retry")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : (
                <ApiKeyTable apiKeys={apiKeys} isLoading={isLoading} />
              )}
            </CardPanel>
          </Card>
          <Card className="!rounded-none">
            <CardPanel>
              <Suspense fallback={null}>
                <SettingsHistory
                  target={{
                    kind: "self",
                    audience: "staff",
                    section: "apiKeys",
                  }}
                />
              </Suspense>
            </CardPanel>
          </Card>
        </CardFrame>

        <CardFrame>
          <Card className="!rounded-none !border-t-0">
            <CardHeader>
              <CardTitle className="inline-flex items-center gap-2 text-base">
                <Plug className="size-4" />
                {t("settings:connectedApps.cardTitle")}
              </CardTitle>
              <CardDescription>
                {t("settings:connectedApps.cardDescription")}
              </CardDescription>
            </CardHeader>
          </Card>
          <Card className="!rounded-none">
            <CardPanel>
              {connectedApps.isError ? (
                <Alert variant="error" role="alert">
                  <AlertTitle>
                    {t("settings:connectedApps.loadError")}
                  </AlertTitle>
                  <AlertAction>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void connectedApps.refetch()}
                    >
                      {t("common:actions.retry")}
                    </Button>
                  </AlertAction>
                </Alert>
              ) : (
                <ConnectedAppsTable
                  apps={connectedApps.data ?? []}
                  isLoading={connectedApps.isLoading}
                />
              )}
            </CardPanel>
          </Card>
        </CardFrame>

        <ServiceKeysCard />
      </div>

      <CreateApiKeyDialog
        open={createDialogOpen}
        onClose={() => setCreateDialogOpen(false)}
        onSuccess={handleCreateSuccess}
      />

      {createdKey && (
        <ApiKeyCreatedModal
          apiKey={createdKey.key}
          keyName={createdKey.name}
          open={true}
          onClose={handleCreatedModalClose}
        />
      )}
    </>
  );
}
