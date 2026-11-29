import { Tabs, TabsList, TabsPanel, TabsTab } from "@taskdesk/ui";
import type { ReactNode } from "react";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import {
  PORTAL_PROJECT_TABS,
  type PortalProjectTab,
} from "@/lib/portal-route-search";

/** A tab with no content hides itself; a hidden or unknown `?tab=` opens Overview. */
export function resolvePortalProjectTab(
  tab: PortalProjectTab | undefined,
  visible: Record<PortalProjectTab, boolean>,
): PortalProjectTab {
  return tab && visible[tab] ? tab : "overview";
}

/**
 * The project workspace tab bar (the agent app's underline `Tabs`). The tab lives in the URL,
 * so the shell adds no route; the active tab's content is passed as `children`.
 */
export function PortalProjectTabs({
  tab,
  onTab,
  visible,
  children,
}: {
  tab: PortalProjectTab;
  onTab: (tab: PortalProjectTab) => void;
  visible: Record<PortalProjectTab, boolean>;
  children?: ReactNode;
}) {
  const { t } = usePortalTranslation("portal");
  const active = resolvePortalProjectTab(tab, visible);
  return (
    <Tabs
      value={active}
      onValueChange={(value) => onTab(value as PortalProjectTab)}
      className="gap-4"
    >
      <TabsList
        variant="underline"
        aria-label={t("projects.detail.tabs.label")}
        className="w-full max-w-full justify-start overflow-x-auto border-b border-border"
      >
        {PORTAL_PROJECT_TABS.filter((name) => visible[name]).map((name) => (
          <TabsTab key={name} value={name}>
            {t(`projects.detail.tabs.${name}`)}
          </TabsTab>
        ))}
      </TabsList>
      <TabsPanel value={active} className="flex flex-col gap-4">
        {children}
      </TabsPanel>
    </Tabs>
  );
}
