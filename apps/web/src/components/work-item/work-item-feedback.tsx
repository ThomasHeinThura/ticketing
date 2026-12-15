import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";

type WorkItemFeedback = {
  /** Polite, visually hidden announcement of a successful change (WCAG 4.1.3). */
  announce: (message: string) => void;
  /** A save answered 409: the Properties column shows the inline "reload latest" alert. */
  conflict: boolean;
  reportConflict: () => void;
  clearConflict: () => void;
};

const WorkItemFeedbackContext = createContext<WorkItemFeedback | null>(null);

const NO_FEEDBACK: WorkItemFeedback = {
  announce: () => {},
  conflict: false,
  reportConflict: () => {},
  clearConflict: () => {},
};

/**
 * Leaf live region so calling `announce()` only re-renders this `<p>` and never broadcasts
 * a React context update to every detail child (G11 assign/state click-to-paint).
 */
function WorkItemLiveRegion({
  onMount,
}: {
  onMount: (setter: ((message: string) => void) | null) => void;
}) {
  const [announcement, setAnnouncement] = useState("");
  const setMessage = useCallback((message: string) => {
    setAnnouncement((previous) =>
      previous === message ? `${message}\u200B` : message,
    );
  }, []);
  const bindRef = useCallback(
    (_node: HTMLParagraphElement | null) => {
      onMount(_node ? setMessage : null);
    },
    [onMount, setMessage],
  );
  return (
    <p
      ref={bindRef}
      role="status"
      className="sr-only"
      data-testid="work-item-status"
    >
      {announcement}
    </p>
  );
}

/**
 * What the title, description and property rows share about saving one work item: one
 * live region for success announcements (mounted before any change, so the message is
 * read), and whether a save hit a version conflict.
 */
export function WorkItemFeedbackProvider({
  children,
}: {
  children: ReactNode;
}) {
  const setterRef = useRef<((message: string) => void) | null>(null);
  const attachLiveRegion = useCallback(
    (setter: ((message: string) => void) | null) => {
      setterRef.current = setter;
    },
    [],
  );
  // A live region only speaks when its text changes, so a repeated message ("Changes
  // saved." twice) alternates a zero-width space to be announced again.
  const announce = useCallback((message: string) => {
    setterRef.current?.(message);
  }, []);
  const [conflict, setConflict] = useState(false);
  const reportConflict = useCallback(() => setConflict(true), []);
  const clearConflict = useCallback(() => setConflict(false), []);
  const value = useMemo(
    () => ({
      announce,
      conflict,
      reportConflict,
      clearConflict,
    }),
    [announce, conflict, reportConflict, clearConflict],
  );
  return (
    <WorkItemFeedbackContext.Provider value={value}>
      <WorkItemLiveRegion onMount={attachLiveRegion} />
      {children}
    </WorkItemFeedbackContext.Provider>
  );
}

export function useWorkItemFeedback() {
  return useContext(WorkItemFeedbackContext) ?? NO_FEEDBACK;
}

export function useHasWorkItemFeedback() {
  return useContext(WorkItemFeedbackContext) !== null;
}
