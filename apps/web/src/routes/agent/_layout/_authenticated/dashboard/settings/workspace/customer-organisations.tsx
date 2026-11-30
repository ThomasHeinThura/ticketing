import { createFileRoute } from "@tanstack/react-router";
import { CustomerOrganisations } from "@/components/settings/customer-organisations/customer-organisations";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/workspace/customer-organisations",
)({
  component: CustomerOrganisations,
});
