import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { McpConsentScreen } from "@/components/mcp-oauth/consent-screen";
import PageTitle from "@/components/page-title";
import { parseMcpConsentSearch } from "@/lib/routes";

/** Remote MCP sign-in consent. `/api/oauth/authorize` redirects here with only the request id. */
export const Route = createFileRoute(
  "/_layout/_authenticated/agent/oauth/consent",
)({
  validateSearch: parseMcpConsentSearch,
  component: ConsentRoute,
});

function ConsentRoute() {
  const { t } = useTranslation();
  const { request } = Route.useSearch();
  return (
    <>
      <PageTitle title={t("settings:mcpConsent.pageTitle")} />
      {request ? (
        <McpConsentScreen requestId={request} />
      ) : (
        <p className="p-8 text-center text-sm text-muted-foreground">
          {t("settings:mcpConsent.expired")}
        </p>
      )}
    </>
  );
}
