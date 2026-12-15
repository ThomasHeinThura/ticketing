import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { GOD_MODE_PAGE_CLASS } from "@/components/god-mode/god-mode-surface";
import { IdentityAccessDenied } from "@/components/god-mode/identity-access-denied";
import { McpConnectors } from "@/components/god-mode/mcp-connectors";
import { McpUsagePanel } from "@/components/god-mode/mcp-usage-panel";
import PageTitle from "@/components/page-title";
import { useInstanceAdminSignal } from "@/hooks/use-instance-admin-signal";

export const Route = createFileRoute("/_layout/_authenticated/god-mode/mcp")({
  component: GodModeMcpRoute,
});

function GodModeMcpRoute() {
  const { t } = useTranslation("godModeMcpUsage");
  const isAdmin = useInstanceAdminSignal();

  return (
    <>
      <PageTitle title={t("title")} />
      <div className={GOD_MODE_PAGE_CLASS}>
        <header className="flex flex-col gap-1">
          <h1 className="text-xl/7 font-semibold tracking-tight">
            {t("title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("description")}
          </p>
        </header>
        {isAdmin ? (
          <>
            <McpConnectors />
            <McpUsagePanel />
          </>
        ) : (
          <IdentityAccessDenied />
        )}
      </div>
    </>
  );
}
