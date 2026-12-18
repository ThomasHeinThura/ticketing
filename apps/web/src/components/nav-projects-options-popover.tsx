/**
 * The sidebar project list options popover content (#1476): search, kind, sort,
 * pinned-only and reset. This module is lazy and namespace-gated: it renders inside a
 * `NamespaceBoundary` in `nav-projects.tsx`, so the deferred `workspace` strings never
 * block or flash on the shell's first paint.
 */
import {
  Input,
  Label,
  PopoverContent,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@taskdesk/ui";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { ProjectListSortPinControls } from "@/components/project-list/project-list-controls";
import type {
  ProjectListKindFilter,
  ProjectListSort,
} from "@/components/project-list/project-list-order";
import { isProjectListKindFilter } from "@/components/project-list/project-list-order";

export default function NavProjectsOptionsPopover({
  search,
  onSearchChange,
  kind,
  onKindChange,
  sort,
  onSortChange,
  pinnedOnly,
  onPinnedOnlyChange,
  onReset,
  autoFocusSearch,
}: {
  search: string;
  onSearchChange: (search: string) => void;
  kind: ProjectListKindFilter;
  onKindChange: (kind: ProjectListKindFilter) => void;
  sort: ProjectListSort;
  onSortChange: (sort: ProjectListSort) => void;
  pinnedOnly: boolean;
  onPinnedOnlyChange: (pinnedOnly: boolean) => void;
  onReset: () => void;
  autoFocusSearch: boolean;
}) {
  const { t } = useTranslation();
  const searchRef = useRef<HTMLInputElement>(null);

  // Keyboard-opened popovers land focus in the search field through Base UI's initial
  // focus handoff; pointer-opened ones leave the trigger focused so a tap never yanks the
  // input (and the soft keyboard) open.

  const kindItems = [
    { value: "all", label: t("workspace:projects.kindAll") },
    { value: "project", label: t("workspace:projects.kindProject") },
    {
      value: "managed_service",
      label: t("workspace:projects.kindManagedService"),
    },
  ];

  return (
    <PopoverContent
      className="w-64 p-3"
      initialFocus={autoFocusSearch ? searchRef : false}
      side="bottom"
      align="end"
      aria-label={t("navigation:projectList.options")}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="nav-projects-search" className="text-xs">
            {t("workspace:projects.searchLabel")}
          </Label>
          <Input
            ref={searchRef}
            id="nav-projects-search"
            type="search"
            size="sm"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={t("workspace:projects.searchPlaceholder")}
            aria-label={t("workspace:projects.searchLabel")}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="nav-projects-kind" className="text-xs">
            {t("workspace:projects.kindFilterLabel")}
          </Label>
          <Select
            items={kindItems}
            value={kind}
            onValueChange={(value) => {
              if (isProjectListKindFilter(value)) onKindChange(value);
            }}
          >
            <SelectTrigger size="sm" id="nav-projects-kind" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {kindItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <ProjectListSortPinControls
          sort={sort}
          onSortChange={onSortChange}
          pinnedOnly={pinnedOnly}
          onPinnedOnlyChange={onPinnedOnlyChange}
          onReset={onReset}
          idPrefix="nav-projects"
        />
      </div>
    </PopoverContent>
  );
}
