import {
  Component,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { shortcuts } from "@/constants/shortcuts";
import { useRegisterShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { waitsForPrimaryContent } from "@/lib/after-primary-content";
import { resettableLazy } from "@/lib/lazy-retry";
import { markPaletteWarmup } from "@/lib/palette-warmup-diagnostics";
import { whenSidebarShown } from "@/lib/sidebar-shown";
import type { CommandPaletteIntent, CommandPaletteRequest } from "./index";

let paletteModule: Promise<typeof import("./index")> | undefined;
/** One download of the palette module, shared by the warm-up prefetch and the lazy mount. */
function loadPaletteModule() {
  if (!paletteModule) {
    markPaletteWarmup("import-start");
    const pending = import("./index").then(
      (module) => {
        markPaletteWarmup("import-resolved");
        return module;
      },
      (error) => {
        if (paletteModule === pending) paletteModule = undefined;
        markPaletteWarmup("import-rejected");
        throw error;
      },
    );
    paletteModule = pending;
  }
  return paletteModule;
}

const Palette = resettableLazy(async () => {
  const module = await loadPaletteModule();
  return { default: module.CommandPalette };
});

class PaletteErrorBoundary extends Component<
  { children: ReactNode; open: boolean; requestId: number | undefined },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(prevProps: Readonly<typeof this.props>) {
    if (
      this.state.failed &&
      ((this.props.open && !prevProps.open) ||
        (this.props.requestId !== undefined &&
          this.props.requestId !== prevProps.requestId))
    ) {
      this.setState({ failed: false });
    }
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

let nextRequestId = 0;

type IdleWindow = Window & {
  requestIdleCallback?: (
    callback: () => void,
    options?: { timeout?: number },
  ) => number;
  cancelIdleCallback?: (handle: number) => void;
};

/** The focused control a shortcut was used from, so a dialog it opens can hand focus back to it. */
function currentFocusOrigin(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body
    ? active
    : null;
}

/** Small eager shortcut boundary; the command UI and its queries load on intent. */
export default function CommandPaletteLauncher() {
  const [requested, setRequested] = useState(false);
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState<CommandPaletteRequest | null>(null);
  const [keepMounted, setKeepMounted] = useState(false);
  const requestedRef = useRef(false);
  // Read in the shortcut's own key handler, before the palette or a dialog moves focus.
  const focusOriginRef = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);
  useLayoutEffect(() => {
    openRef.current = open;
  }, [open]);
  const idleMountRef = useRef<number | undefined>(undefined);

  const cancelIdleMount = useCallback(() => {
    const handle = idleMountRef.current;
    if (handle === undefined) return;
    (window as IdleWindow).cancelIdleCallback?.(handle);
    idleMountRef.current = undefined;
  }, []);

  const dispatch = useCallback(
    (intent: CommandPaletteIntent) => {
      // With the palette open, the origin is what had focus before it opened.
      if (!openRef.current) focusOriginRef.current = currentFocusOrigin();
      cancelIdleMount();
      requestedRef.current = true;
      setRequested(true);
      setRequest({ id: ++nextRequestId, intent });
    },
    [cancelIdleMount],
  );
  const togglePalette = useCallback(() => {
    if (!openRef.current) focusOriginRef.current = currentFocusOrigin();
    cancelIdleMount();
    requestedRef.current = true;
    setRequested(true);
    // `open` already controls the warmed dialog. Sending the same intent through
    // its effect added another request/acknowledgement render to each toggle.
    // A direct toggle also supersedes an older, still-pending command intent.
    setRequest(null);
    setOpen((current) => !current);
  }, [cancelIdleMount]);

  useRegisterShortcuts({
    shortcuts: { [shortcuts.search.prefix]: () => dispatch("search") },
    modifierShortcuts: {
      [shortcuts.palette.prefix]: {
        [shortcuts.palette.open]: togglePalette,
      },
    },
    sequentialShortcuts: {
      [shortcuts.project.prefix]: {
        [shortcuts.project.list]: () => dispatch("projects"),
        [shortcuts.project.create]: () => dispatch("create-project"),
      },
      [shortcuts.task.prefix]: {
        [shortcuts.task.create]: () => dispatch("create-task"),
      },
      [shortcuts.workspace.prefix]: {
        [shortcuts.workspace.create]: () => dispatch("create-workspace"),
      },
    },
  });

  const onRequestHandled = useCallback((id: number) => {
    setRequest((current) => (current?.id === id ? null : current));
  }, []);

  useEffect(() => {
    if (keepMounted) markPaletteWarmup("warm-commit");
  }, [keepMounted]);

  useEffect(() => {
    // On the heavy work and board screens, wait for their real primary content
    // paint before warming the closed palette. Explicit shortcut intent still
    // loads immediately through `requested`.
    const waitsForPrimary = waitsForPrimaryContent(window.location.pathname);
    let firstFrame: number | undefined;
    let secondFrame: number | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let observer: MutationObserver | undefined;
    let cancelled = false;
    const idleWindow = window as IdleWindow;
    let started = false;
    let warmLoaded = false;
    const commitWarmMount = () => {
      if (cancelled || requestedRef.current) return;
      if (warmLoaded) {
        setKeepMounted(true);
        return;
      }
      void loadPaletteModule().then(
        () => {
          if (!cancelled && !requestedRef.current) setKeepMounted(true);
        },
        () => {},
      );
    };
    const mountAfterCommit = () => {
      if (cancelled || requestedRef.current || started) return;
      started = true;
      if (fallbackTimer !== undefined) {
        clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
      }
      markPaletteWarmup("primary-ready");
      // Start the download now; only the mount waits (for the sidebar on the heavy screens,
      // then for paint frames and idle time).
      void loadPaletteModule().then(
        () => {
          warmLoaded = true;
        },
        () => {},
      );
      // On those screens the sidebar has already taken its turn, so idle time is only
      // waited for briefly: the popup must be up well inside G11's 5 s.
      if (waitsForPrimary)
        void whenSidebarShown().then(() => {
          markPaletteWarmup("sidebar-ready");
          if (!cancelled && !requestedRef.current) mountWhenIdle(300);
        });
      else mountWhenIdle(1_000);
    };
    const mountWhenIdle = (idleTimeoutMs: number) => {
      markPaletteWarmup("frames-scheduled");
      firstFrame = requestAnimationFrame(() => {
        markPaletteWarmup("first-frame");
        if (cancelled || requestedRef.current) return;
        secondFrame = requestAnimationFrame(() => {
          markPaletteWarmup("second-frame");
          if (cancelled || requestedRef.current) return;
          if (typeof idleWindow.requestIdleCallback !== "function") {
            commitWarmMount();
            return;
          }
          // Bounded, so a busy main thread on a slow machine cannot leave the palette cold.
          idleMountRef.current = idleWindow.requestIdleCallback(
            () => {
              markPaletteWarmup("idle-fired");
              idleMountRef.current = undefined;
              commitWarmMount();
            },
            { timeout: idleTimeoutMs },
          );
        });
      });
    };
    if (waitsForPrimary) {
      if (document.querySelector("[data-primary-content-ready='true']")) {
        mountAfterCommit();
      } else {
        observer = new MutationObserver(() => {
          if (requestedRef.current) {
            observer?.disconnect();
            if (fallbackTimer !== undefined) {
              clearTimeout(fallbackTimer);
              fallbackTimer = undefined;
            }
            return;
          }
          if (
            !waitsForPrimaryContent(window.location.pathname) ||
            document.querySelector("[data-primary-content-ready='true']")
          ) {
            observer?.disconnect();
            mountAfterCommit();
          }
        });
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["data-primary-content-ready"],
        });
        fallbackTimer = setTimeout(() => {
          observer?.disconnect();
          mountAfterCommit();
        }, 3_000);
      }
    } else {
      mountAfterCommit();
    }
    return () => {
      cancelled = true;
      observer?.disconnect();
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
      if (firstFrame !== undefined) cancelAnimationFrame(firstFrame);
      if (secondFrame !== undefined) cancelAnimationFrame(secondFrame);
      cancelIdleMount();
    };
  }, [cancelIdleMount]);

  if (!requested && !keepMounted) return null;
  const PaletteComponent = Palette.Component;
  return (
    <PaletteErrorBoundary open={open} requestId={request?.id}>
      <Suspense fallback={null}>
        <PaletteComponent
          open={open}
          onOpenChange={setOpen}
          request={request}
          onRequestHandled={onRequestHandled}
          keepMounted={keepMounted}
          focusOriginRef={focusOriginRef}
        />
      </Suspense>
    </PaletteErrorBoundary>
  );
}
