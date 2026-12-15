import {
  type ControlledSelection,
  useControlledSelectionShortcuts,
} from "@/hooks/use-controlled-selection-shortcuts";

import { Route } from "@/routes/agent/_layout/_authenticated/agent/projects/$projectKey/work";

const hasItem = (search: { item?: string }) => Boolean(search.item);

// Load the listener with the selection toolbar, before its capability check enables shortcuts.
export default function SelectionShortcuts({
  enabled,
  ...selection
}: ControlledSelection & { enabled: boolean }) {
  const hasOpenItem = Route.useSearch({ select: hasItem });
  useControlledSelectionShortcuts(enabled && !hasOpenItem, selection);
  return null;
}
