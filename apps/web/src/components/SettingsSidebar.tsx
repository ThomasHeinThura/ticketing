import { useNavigate } from "@tanstack/react-router";
import {
  Button,
  Input,
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@taskdesk/ui";
import { ChevronLeft } from "lucide-react";
import {
  createContext,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { ActionTooltip } from "@/components/common/action-tooltip";

type SettingsSidebarContextValue = {
  workspaceId?: string;
  workspaceLoading?: boolean;
  backToProject?: string;
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
  filter: string;
  setFilter: (filter: string) => void;
};

const SettingsSidebarContext = createContext<SettingsSidebarContextValue>({
  workspaceId: undefined,
  workspaceLoading: false,
  backToProject: undefined,
  menuOpen: false,
  setMenuOpen: () => {},
  filter: "",
  setFilter: () => {},
});

export function SettingsSidebarProvider({
  children,
  workspaceId,
  workspaceLoading = false,
  backToProject,
  menuOpen,
  setMenuOpen,
}: {
  children: ReactNode;
  workspaceId?: string;
  workspaceLoading?: boolean;
  backToProject?: string;
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
}): ReactElement {
  const [filter, setFilter] = useState("");
  const value = useMemo(
    () => ({
      workspaceId,
      workspaceLoading,
      backToProject,
      menuOpen,
      setMenuOpen,
      filter,
      setFilter,
    }),
    [
      workspaceId,
      workspaceLoading,
      backToProject,
      menuOpen,
      setMenuOpen,
      filter,
    ],
  );

  return (
    <SettingsSidebarContext.Provider value={value}>
      {children}
    </SettingsSidebarContext.Provider>
  );
}

export function useSettingsSidebarFilter() {
  const { filter } = useContext(SettingsSidebarContext);
  return filter.trim().toLocaleLowerCase();
}

function SettingsSearch({
  inputRef,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useTranslation();
  const { filter, setFilter } = useContext(SettingsSidebarContext);
  return (
    <div className="px-2 pt-2">
      <Input
        ref={inputRef}
        aria-label={t("settings:filterSettings")}
        placeholder={t("settings:filterSettingsPlaceholder")}
        value={filter}
        onChange={(event) => setFilter(event.target.value)}
      />
    </div>
  );
}

/**
 * Returns from settings to the active workspace or project board, or explains via tooltip why the
 * button is disabled when a zero-workspace instance admin visits God Mode.
 */
export function SettingsBackButton({
  workspaceId,
  workspaceLoading = false,
  backToProject,
  className,
  wrapperClassName,
  iconClassName,
}: {
  workspaceId?: string;
  workspaceLoading?: boolean;
  backToProject?: string;
  className?: string;
  wrapperClassName: string;
  iconClassName?: string;
}): ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  // Avoid flashing the zero-workspace tooltip while active workspace membership is still loading.
  const disabledReason =
    workspaceId || workspaceLoading
      ? undefined
      : t("auth:onboarding.noWorkspace.title");
  const button = (
    <Button
      variant="ghost"
      size="sm"
      disabled={!workspaceId}
      aria-description={disabledReason}
      className={className}
      onClick={() => {
        if (!workspaceId) return;
        if (backToProject) navigate({ href: backToProject });
        else navigate({ to: "/agent" });
      }}
    >
      <ChevronLeft aria-hidden="true" className={iconClassName} />
      {backToProject
        ? t("navigation:page.backToProject")
        : t("navigation:page.backToWorkspace")}
    </Button>
  );
  if (!disabledReason) return button;
  // A disabled Button ignores pointer events, so the reason tooltip sits on a wrapper.
  return (
    <ActionTooltip label={disabledReason}>
      <span className={wrapperClassName}>{button}</span>
    </ActionTooltip>
  );
}

export default function SettingsSidebar({
  children,
}: {
  children: ReactNode;
}): ReactElement {
  const { t } = useTranslation();
  const {
    workspaceId,
    workspaceLoading,
    backToProject,
    menuOpen,
    setMenuOpen,
  } = useContext(SettingsSidebarContext);
  const desktopInputRef = useRef<HTMLInputElement>(null);
  const mobileInputRef = useRef<HTMLInputElement>(null);
  const { filter, setFilter } = useContext(SettingsSidebarContext);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const input =
        menuOpen && mobileInputRef.current?.getClientRects().length
          ? mobileInputRef.current
          : desktopInputRef.current?.getClientRects().length
            ? desktopInputRef.current
            : null;
      const editable =
        event.target instanceof Element &&
        event.target.closest(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [contenteditable="true"]',
        );
      const target = event.target instanceof Element ? event.target : null;
      const targetDialog = target?.closest(
        '[role="dialog"], [role="alertdialog"]',
      );
      const activeDialog =
        document.activeElement instanceof Element
          ? document.activeElement.closest(
              '[role="dialog"], [role="alertdialog"]',
            )
          : null;
      const hasBlockingDialog =
        Boolean(targetDialog && !targetDialog.contains(input)) ||
        Boolean(activeDialog && !activeDialog.contains(input)) ||
        Array.from(
          document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
        ).some(
          (dialog) =>
            dialog.getClientRects().length > 0 && !dialog.contains(input),
        );
      if (hasBlockingDialog) return;
      if (event.key === "/" && input && !editable) {
        event.preventDefault();
        event.stopImmediatePropagation();
        input.focus();
      } else if (
        event.key === "Escape" &&
        input === document.activeElement &&
        filter
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        setFilter("");
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [filter, menuOpen, setFilter]);

  return (
    <>
      {/* Docked from lg up; below lg (768 px tablets too) the same menu opens as a sheet so
          the settings page gets the full width (UX-10). */}
      <aside
        className="hidden h-full w-64 shrink-0 overflow-y-auto lg:block"
        data-scroll-owner="nav"
      >
        <SettingsSearch inputRef={desktopInputRef} />
        {children}
      </aside>
      <Sheet onOpenChange={setMenuOpen} open={menuOpen}>
        <SheetPopup
          side="left"
          className="w-64 bg-sidebar p-0 text-sidebar-foreground lg:hidden"
          closeLabel={t("common:actions.close")}
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{t("common:sidebar.title")}</SheetTitle>
            <SheetDescription>
              {t("common:sidebar.mobileDescription")}
            </SheetDescription>
          </SheetHeader>
          <div className="shrink-0 border-b border-sidebar-border p-2 pr-14">
            <SettingsBackButton
              workspaceId={workspaceId}
              workspaceLoading={workspaceLoading}
              backToProject={backToProject}
              className="w-full justify-start text-sm font-normal"
              wrapperClassName="block w-full"
              iconClassName="size-4"
            />
          </div>
          <div
            className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain"
            data-scroll-owner="nav"
          >
            <SettingsSearch inputRef={mobileInputRef} />
            {children}
          </div>
        </SheetPopup>
      </Sheet>
    </>
  );
}
