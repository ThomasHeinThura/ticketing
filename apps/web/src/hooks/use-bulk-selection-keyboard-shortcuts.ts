import useBulkSelectionStore from "@/store/bulk-selection";
import {
  type ControlledSelection,
  useControlledSelectionShortcuts,
} from "./use-controlled-selection-shortcuts";

export function useBulkSelectionKeyboardShortcuts(
  enabled = true,
  controlled?: ControlledSelection,
) {
  const storeSelectAll = useBulkSelectionStore((state) => state.selectAll);
  const storeClearSelection = useBulkSelectionStore(
    (state) => state.clearSelection,
  );
  useControlledSelectionShortcuts(
    enabled,
    controlled ?? {
      selectAll: storeSelectAll,
      clearSelection: storeClearSelection,
    },
  );
}
