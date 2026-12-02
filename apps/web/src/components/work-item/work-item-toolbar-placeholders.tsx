import { Button } from "@taskdesk/ui";
import { useTranslation } from "react-i18next";

// The work route's toolbar actions load in their own chunks and appear only once permission is
// known. Until then these hold their exact footprint (same Kaneo button, size and label), kept
// invisible and inert, so the toolbar does not grow, or wrap onto a second row and push the
// loaded board or list down, when the real actions arrive (G13).

/** The switch's footprint while its chunk or capabilities load: invisible and inert. */
export function WorkItemSelectionTogglePlaceholder() {
  const { t } = useTranslation();
  return (
    <Button
      variant="outline"
      size="sm"
      className="invisible"
      aria-hidden="true"
      tabIndex={-1}
      disabled
    >
      {t("workItems:bulk.selectMode")}
    </Button>
  );
}

/** The create action's footprint while its chunk or permission loads: invisible and inert. */
export function WorkItemCreateTriggerPlaceholder() {
  const { t } = useTranslation();
  return (
    <Button
      size="sm"
      className="invisible"
      aria-hidden="true"
      tabIndex={-1}
      disabled
    >
      {t("workItems:create.trigger")}
    </Button>
  );
}

/** The left filter controls' footprint before toolbar controls hydrate, preventing wrap/row CLS on narrow screens. */
export function WorkItemListControlsPlaceholder() {
  const { t } = useTranslation();
  return (
    <div className="flex items-center gap-1.5" aria-hidden="true">
      <Button
        variant="ghost"
        size="xs"
        className="invisible shrink-0"
        tabIndex={-1}
        disabled
      >
        {t("workItems:filter.addFilter")}
      </Button>
      <Button
        variant="ghost"
        size="xs"
        className="invisible shrink-0"
        tabIndex={-1}
        disabled
      >
        {t("workItems:filter.advanced")}
      </Button>
    </div>
  );
}

/** The sort button's footprint while its chunk loads: invisible and inert. */
export function WorkItemSortControlPlaceholder() {
  const { t } = useTranslation();
  return (
    <Button
      variant="ghost"
      className="invisible inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium"
      aria-hidden="true"
      tabIndex={-1}
      disabled
    >
      {t("tasks:sort.ascending")}
    </Button>
  );
}
