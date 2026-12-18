/**
 * Shared personal project list controls (#1476): sort mode, pinned-only and reset.
 * Both the sidebar options popover and the projects page toolbar compose these; every
 * string lives in the deferred `workspace` namespace, so the sidebar only renders them
 * inside a namespace boundary.
 */
import {
  Button,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from "@taskdesk/ui";
import { useTranslation } from "react-i18next";
import {
  isProjectListSort,
  PROJECT_LIST_SORTS,
  type ProjectListSort,
} from "@/components/project-list/project-list-order";

export function useProjectListSortItems() {
  const { t } = useTranslation();
  const labels: Record<ProjectListSort, string> = {
    custom: t("workspace:projects.sortCustom"),
    name_asc: t("workspace:projects.sortNameAsc"),
    name_desc: t("workspace:projects.sortNameDesc"),
    updated_desc: t("workspace:projects.sortUpdatedDesc"),
    created_desc: t("workspace:projects.sortCreatedDesc"),
  };
  return PROJECT_LIST_SORTS.map((value) => ({ value, label: labels[value] }));
}

export function ProjectListSortPinControls({
  sort,
  onSortChange,
  pinnedOnly,
  onPinnedOnlyChange,
  onReset,
  idPrefix,
}: {
  sort: ProjectListSort;
  onSortChange: (sort: ProjectListSort) => void;
  pinnedOnly: boolean;
  onPinnedOnlyChange: (pinnedOnly: boolean) => void;
  onReset: () => void;
  idPrefix: string;
}) {
  const { t } = useTranslation();
  const sortItems = useProjectListSortItems();
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${idPrefix}-sort`} className="text-xs">
          {t("workspace:projects.sortLabel")}
        </Label>
        <Select
          items={sortItems}
          value={sort}
          onValueChange={(value) => {
            if (isProjectListSort(value)) onSortChange(value);
          }}
        >
          <SelectTrigger size="sm" id={`${idPrefix}-sort`} className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {sortItems.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={`${idPrefix}-pinned-only`} className="text-xs">
          {t("workspace:projects.pinnedOnly")}
        </Label>
        <Switch
          id={`${idPrefix}-pinned-only`}
          checked={pinnedOnly}
          onCheckedChange={(checked) => onPinnedOnlyChange(checked === true)}
        />
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="self-start text-muted-foreground"
        onClick={onReset}
      >
        {t("workspace:projects.resetToDefault")}
      </Button>
    </div>
  );
}
