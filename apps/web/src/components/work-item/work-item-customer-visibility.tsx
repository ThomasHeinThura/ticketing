import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
} from "@taskdesk/ui";
import { Eye, EyeOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ActionTooltip } from "@/components/common/action-tooltip";
import { cn } from "@/lib/cn";
import { propertyTriggerProps } from "./work-item-property-row";

const PREVIEW_ITEMS = [
  "title",
  "status",
  "priority",
  "dates",
  "description",
  "publicComments",
] as const;

type Props = {
  workItem: { customerVisibility: string };
  /** `work_item:update`; without it the control is not shown. */
  canEdit: boolean;
  /** `feature.customer_portal` for the item's project. */
  portalEnabled: boolean;
  pending?: boolean;
  compact?: boolean;
  onChange: (next: "private" | "organisation") => void;
};

/**
 * `CP-16`: share one work item with the customer organisation. One Kaneo property row and
 * popover, with a preview of exactly what customers will see. Unsharing stays possible while
 * the project's portal is off; sharing does not.
 */
export default function WorkItemCustomerVisibility({
  workItem,
  canEdit,
  portalEnabled,
  pending = false,
  compact = false,
  onChange,
}: Props) {
  const { t } = useTranslation();
  if (!canEdit) return null;
  const shared = workItem.customerVisibility === "organisation";
  const blocked = !portalEnabled && !shared;
  const Icon = shared ? Eye : EyeOff;
  return (
    <Popover>
      <ActionTooltip label={t("workItems:customerVisibility.label")}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            {...propertyTriggerProps(true, compact)}
            data-testid="work-item-customer-visibility-control"
          >
            <Icon className="h-4 w-4 text-muted-foreground" />
            <span className="sr-only">
              {t("workItems:customerVisibility.label")}
            </span>
            <span
              aria-hidden="true"
              className={cn(
                "truncate font-semibold text-xs",
                !shared && "text-muted-foreground",
              )}
            >
              {t(
                shared
                  ? "workItems:customerVisibility.shared"
                  : "workItems:customerVisibility.private",
              )}
            </span>
          </Button>
        </PopoverTrigger>
      </ActionTooltip>
      <PopoverContent className="w-72 gap-3 p-3" align="start">
        <div className="flex items-center justify-between gap-3">
          <span
            id="work-item-customer-visibility-label"
            className="font-medium text-sm"
          >
            {t("workItems:customerVisibility.label")}
          </span>
          <Switch
            aria-labelledby="work-item-customer-visibility-label"
            checked={shared}
            disabled={pending || blocked}
            onCheckedChange={(next) =>
              onChange(next ? "organisation" : "private")
            }
          />
        </div>
        {blocked ? (
          <p className="text-muted-foreground text-xs" role="status">
            {t("workItems:customerVisibility.portalOff")}
          </p>
        ) : null}
        <div className="flex flex-col gap-1">
          <span className="font-medium text-xs">
            {t("workItems:customerVisibility.previewTitle")}
          </span>
          <ul
            className="list-disc pl-4 text-muted-foreground text-xs"
            data-testid="work-item-customer-visibility-preview"
          >
            {PREVIEW_ITEMS.map((item) => (
              <li key={item}>
                {t(`workItems:customerVisibility.preview.${item}`)}
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground text-xs">
            {t("workItems:customerVisibility.neverShared")}
          </p>
        </div>
      </PopoverContent>
    </Popover>
  );
}
