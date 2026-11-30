import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Button,
  ButtonGroup,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@taskdesk/ui";
import { ChevronDown, Plus } from "lucide-react";
import { getPortalCatalogue } from "@/fetchers/intake";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { routes } from "@/lib/portal-route-builders";

/** The free-form request type the server seeds for each workspace (`general-<workspace-slug>`). */
export const GENERAL_REQUEST_TYPE_PREFIX = "general-";

/**
 * "New ticket": the catalogue is the default path. When the organisation has a General request
 * type (an administrator can unassign it), a menu beside the button also offers "Something else"
 * for what no request type covers. `projectKey` carries the project the screen is scoped to.
 */
export function PortalNewTicketButton({
  portalUserId,
  projectKey,
}: {
  portalUserId: string;
  projectKey?: string;
}) {
  const { t } = usePortalTranslation("portal");
  const navigate = useNavigate();
  // The catalogue page reads the same query, so opening it afterwards costs no second request.
  const catalogue = useQuery({
    queryKey: ["portal", portalUserId, "catalogue", undefined],
    queryFn: () => getPortalCatalogue(),
    retry: false,
    staleTime: 60_000,
  });
  // One General type per workspace: the one whose workspace holds the scoped project comes first.
  const generals = (catalogue.data?.requestTypes ?? []).filter((entry) =>
    entry.key.startsWith(GENERAL_REQUEST_TYPE_PREFIX),
  );
  // A scoped screen only offers the General type of the workspace that holds its project: another
  // workspace's type would file the ticket into a project the customer never chose.
  const general = projectKey
    ? generals.find((entry) =>
        entry.projects.some((project) => project.key === projectKey),
      )
    : (generals.find((entry) => entry.projects.length > 0) ?? generals[0]);
  const label = t("requests.newRequest");
  const search = projectKey ? { project: projectKey } : {};
  const primary = (
    <Button
      aria-label={label}
      className="max-sm:size-9 max-sm:px-0"
      render={<Link to={routes.portalCatalogue.path} search={search} />}
    >
      <Plus className="size-4" aria-hidden="true" />
      <span className="max-sm:sr-only">{label}</span>
    </Button>
  );
  if (!general) return primary;
  return (
    <ButtonGroup>
      {primary}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              aria-label={t("requests.newRequestOptions")}
              className="max-sm:size-9 max-sm:px-0"
              size="icon"
            />
          }
        >
          <ChevronDown className="size-4" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onClick={() =>
              void navigate({
                to: routes.portalCatalogue.path,
                search,
              })
            }
          >
            {t("requests.fromRequestType")}
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() =>
              void navigate({
                to: routes.portalCatalogue.path,
                search: { ...search, key: general.key },
              })
            }
          >
            {t("requests.somethingElse")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </ButtonGroup>
  );
}
