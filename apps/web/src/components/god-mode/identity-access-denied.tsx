import { Alert, AlertDescription, AlertTitle } from "@taskdesk/ui";
import { useTranslation } from "react-i18next";

/** Shown instead of any identity form or data when the session is not an instance administrator. */
export function IdentityAccessDenied({
  asHeading = false,
}: {
  asHeading?: boolean;
} = {}) {
  const { t } = useTranslation("identityConnections");
  return (
    <Alert variant="error">
      <AlertTitle>
        {asHeading ? <h1>{t("list.deniedTitle")}</h1> : t("list.deniedTitle")}
      </AlertTitle>
      <AlertDescription>
        <p>{t("errors.denied")}</p>
      </AlertDescription>
    </Alert>
  );
}
