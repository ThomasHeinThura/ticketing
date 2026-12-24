import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useWorkspaceSettingsAccess } from "@/hooks/use-workspace-settings-access";
import {
  isSettingsDestinationVisible,
  settingsRegistry,
} from "@/lib/settings-registry";

export type CommandPaletteSettingsItem = {
  id: string;
  label: string;
  href: string;
};

type CommandPaletteSettingsItemsProps = {
  workspaceId?: string;
  visibleSettings: Record<string, boolean | undefined>;
  activeProjectId?: string;
  onItemsChange: (items: CommandPaletteSettingsItem[]) => void;
};

/**
 * Headless settings destination resolver rendered inside `NamespaceBoundary` so deferred
 * settings namespaces are loaded before the command palette reads any destination label.
 */
export function CommandPaletteSettingsItems({
  workspaceId,
  visibleSettings,
  activeProjectId,
  onItemsChange,
}: CommandPaletteSettingsItemsProps) {
  const { t } = useTranslation();
  const workspaceSettings = useWorkspaceSettingsAccess(workspaceId, {
    enabled: Boolean(workspaceId),
  });
  const requirements = { ...visibleSettings, ...workspaceSettings };
  const lastKeyRef = useRef<string>("");

  const items: CommandPaletteSettingsItem[] = settingsRegistry
    .filter(
      (item) =>
        isSettingsDestinationVisible(item, requirements) &&
        (item.scope !== "project" || Boolean(activeProjectId)),
    )
    .map((item) => ({
      id: item.id,
      label: t(item.titleKey),
      href: item.path.replace("$projectId", activeProjectId ?? "$projectId"),
    }));

  const fingerprint = items
    .map((item) => `${item.id}\0${item.label}\0${item.href}`)
    .join("\n");

  useLayoutEffect(() => {
    if (lastKeyRef.current === fingerprint) return;
    lastKeyRef.current = fingerprint;
    onItemsChange(items);
  });

  useLayoutEffect(
    () => () => {
      lastKeyRef.current = "";
      onItemsChange([]);
    },
    [onItemsChange],
  );

  return null;
}
