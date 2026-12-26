import { Link } from "@tanstack/react-router";
import { Alert, AlertAction, AlertDescription, Button } from "@taskdesk/ui";
import { Info, TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ReportDiagnostic } from "@/fetchers/report";
import { routes } from "@/lib/routes";

/** The diagnostics this screen words itself; a code it does not know is not shown. */
const VARIANTS: Record<string, "warning" | "info"> = {
  sla_policies_unpublished: "warning",
  sla_no_policy_assigned: "warning",
  sla_open_items_unpinned: "warning",
  projects_without_health: "info",
  projects_without_organisation: "info",
};

/** The only places a diagnostic may link to: the server's path is never used as a URL itself. */
const ACTIONS = new Map<
  string,
  {
    to: typeof routes.slaPolicies.path | typeof routes.agentHome.path;
    label: string;
  }
>([
  [
    "/dashboard/settings/workspace/sla-policies",
    { to: routes.slaPolicies.path, label: "manageSlaPolicies" },
  ],
  ["/agent/projects", { to: routes.agentHome.path, label: "viewProjects" }],
]);

/** What makes a report's numbers incomplete, and where to fix it. */
export function ReportDiagnostics({
  diagnostics,
  compact,
  canManageSlaPolicies,
}: {
  diagnostics?: ReportDiagnostic[] | undefined;
  compact?: boolean;
  /** `sla_policy:manage`: without it the SLA warnings show with no way in that would be refused. */
  canManageSlaPolicies?: boolean;
}) {
  const { t } = useTranslation();
  const known = (diagnostics ?? []).filter((entry) =>
    Object.hasOwn(VARIANTS, entry.code),
  );
  if (known.length === 0) return null;
  return (
    <div className={compact ? "space-y-1.5" : "space-y-2"}>
      {known.map(({ code, count, actionPath }) => {
        const variant = VARIANTS[code];
        const Icon = variant === "warning" ? TriangleAlert : Info;
        const found = ACTIONS.get(actionPath ?? "");
        const action =
          found?.to === routes.slaPolicies.path && !canManageSlaPolicies
            ? undefined
            : found;
        return (
          <Alert
            key={code}
            variant={variant}
            className={compact ? "py-2" : undefined}
          >
            <Icon aria-hidden="true" />
            <AlertDescription>
              {t(`reports:diagnostics.${code}`, { count })}
            </AlertDescription>
            {action ? (
              <AlertAction>
                <Button
                  variant="outline"
                  size="sm"
                  render={<Link to={action.to} />}
                >
                  {t(`reports:diagnostics.actions.${action.label}`)}
                </Button>
              </AlertAction>
            ) : null}
          </Alert>
        );
      })}
    </div>
  );
}
