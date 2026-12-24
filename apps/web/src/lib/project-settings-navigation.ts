import type { LucideIcon } from "lucide-react";
import {
  GitBranch,
  PiggyBank,
  Ruler,
  Settings,
  Tag,
  ToggleRight,
  Users,
  Zap,
} from "lucide-react";
import { settingsRegistry } from "@/lib/settings-registry";

type Translator = (key: string) => string;

export function getProjectSettingsMenuItems(
  t: Translator,
  access: {
    canManageProjectSettings: boolean;
    canManageFeatures?: boolean;
    canReadBudgets?: boolean;
    canLogTime?: boolean;
    canReadEstimates?: boolean;
  },
): Array<{
  title: string;
  icon: LucideIcon;
  segment:
    | "general"
    | "workflow"
    | "labels"
    | "members"
    | "features"
    | "automations"
    | "estimates"
    | "budget";
  path: string;
}> {
  const pathFor = (segment: string) =>
    settingsRegistry.find((entry) => entry.id === `project-${segment}`)?.path ??
    `/dashboard/settings/projects/$projectId/${segment}`;
  const items: ReturnType<typeof getProjectSettingsMenuItems> = [
    {
      title: t("settings:projectGeneral.title"),
      icon: Settings,
      segment: "general",
      path: pathFor("general"),
    },
    {
      title: t("settings:projectMembers.title"),
      icon: Users,
      segment: "members",
      path: pathFor("members"),
    },
    {
      title: t("settings:workspaceLabels.title"),
      icon: Tag,
      segment: "labels",
      path: pathFor("labels"),
    },
    {
      title: t("settings:projectWorkflow.title"),
      icon: GitBranch,
      segment: "workflow",
      path: pathFor("workflow"),
    },
  ];
  // Features uses the selected project's own settings grant. Keep the existing Automations
  // navigation pending the separately tracked project-scoped automation capability.
  if (access.canManageFeatures ?? access.canManageProjectSettings)
    items.push({
      title: t("settings:projectFeatures.title"),
      icon: ToggleRight,
      segment: "features",
      path: pathFor("features"),
    });
  if (access.canManageProjectSettings)
    items.push({
      title: t("automations:project.navTitle"),
      icon: Zap,
      segment: "automations",
      path: pathFor("automations"),
    });
  if (access.canReadEstimates || access.canManageProjectSettings)
    items.push({
      title: t("agile:estimates.navTitle"),
      icon: Ruler,
      segment: "estimates",
      path: pathFor("estimates"),
    });
  // The page also serves billable settings, which require workspace time_entry:create.
  if (access.canReadBudgets || access.canLogTime)
    items.push({
      title: t("timeTracking:budget.navTitle"),
      icon: PiggyBank,
      segment: "budget",
      path: pathFor("budget"),
    });
  return items;
}
