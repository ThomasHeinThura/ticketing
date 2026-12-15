import {
  Button,
  Card,
  Popover,
  PopoverPopup,
  PopoverTrigger,
} from "@taskdesk/ui";
import { CircleHelp, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

export type GodModeTileTone =
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "muted";

const TILE_TONE_CLASS: Record<GodModeTileTone, string> = {
  info: "bg-info/8 text-info-foreground",
  success: "bg-success/8 text-success-foreground",
  warning: "bg-warning/10 text-warning-foreground",
  destructive: "bg-destructive/10 text-destructive-foreground",
  muted: "bg-muted text-foreground",
};

export const GOD_MODE_PAGE_CLASS =
  "flex w-full max-w-[960px] flex-col gap-6 px-1 pb-6 sm:px-2 lg:px-0";

export const GOD_MODE_WIDE_PAGE_CLASS =
  "flex min-h-full w-full max-w-[1160px] flex-col gap-6 px-1 pb-6 sm:px-2 lg:px-0";

/**
 * Tinted 36px (32px on narrow viewports) icon tile matching the approved v2 design.
 */
export function GodModeIconTile({
  icon: Icon,
  tone = "info",
  className,
}: {
  icon: LucideIcon;
  tone?: GodModeTileTone;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "grid size-8 shrink-0 place-items-center rounded-[10px] sm:size-9",
        TILE_TONE_CLASS[tone],
        className,
      )}
    >
      <Icon className="size-[18px]" />
    </span>
  );
}

/**
 * Grouped section with an optional heading row and an outlined Card containing inset dividers.
 */
export function GodModeSection({
  id,
  title,
  headingId,
  headerAction,
  children,
  className,
}: {
  id?: string;
  title?: ReactNode;
  headingId?: string;
  headerAction?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className={cn("scroll-mt-20 space-y-2.5", className)}
    >
      {title || headerAction ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {title ? (
            <h2
              id={headingId}
              tabIndex={headingId ? -1 : undefined}
              className="rounded-sm text-base/6 font-semibold tracking-tight outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              {title}
            </h2>
          ) : (
            <span />
          )}
          {headerAction}
        </div>
      ) : null}
      <Card className="divide-y divide-border px-4 sm:px-5">{children}</Card>
    </section>
  );
}

/**
 * Single row inside a GodModeSection Card, with an optional icon tile, title, tag, hint and
 * trailing action controls.
 */
export function GodModeRow({
  icon,
  tone = "info",
  title,
  tag,
  description,
  children,
  inlineActionsOnMobile = false,
  className,
}: {
  icon?: LucideIcon;
  tone?: GodModeTileTone;
  title: ReactNode;
  tag?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  inlineActionsOnMobile?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex gap-3 py-4",
        inlineActionsOnMobile
          ? "flex-row items-center justify-between gap-4"
          : "flex-col sm:flex-row sm:items-center sm:justify-between sm:gap-4",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center sm:gap-3.5">
        {icon ? (
          <GodModeIconTile
            icon={icon}
            tone={tone}
            className={inlineActionsOnMobile ? "max-sm:hidden" : undefined}
          />
        ) : null}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-sm/5 font-medium text-foreground">
            {title}
            {tag}
          </div>
          {description ? (
            <div className="mt-0.5 break-words text-xs/4.5 text-muted-foreground">
              {description}
            </div>
          ) : null}
        </div>
      </div>
      {children ? (
        <div
          className={cn(
            "flex max-w-full shrink-0 flex-wrap items-center gap-3",
            inlineActionsOnMobile
              ? "justify-end"
              : "w-full justify-end sm:w-auto sm:self-center",
          )}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Keyboard-accessible help popover trigger (Base UI Popover returns focus on Escape).
 */
export function GodModeHelpButton({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="size-6.5 text-muted-foreground"
            aria-label={label}
          />
        }
      >
        <CircleHelp className="size-4" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverPopup className="max-w-72 p-4 text-sm/5">{children}</PopoverPopup>
    </Popover>
  );
}
