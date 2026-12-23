"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import type * as React from "react";

import { cn } from "../lib/cn";
import { useKeyboardPress } from "../lib/use-keyboard-press";
import { ScrollArea } from "./scroll-area";

/**
 * Tables scroll horizontally inside a named region. Keep badge, status, date and action columns
 * compact with `w-px whitespace-nowrap`; let only the primary text column flex with
 * `min-w-0 truncate`. Avoid `table-fixed` with percentage widths and wide `min-w-[44rem]`
 * inside narrow panes: both force the region open instead of letting the column shrink.
 */
function Table({
  className,
  scrollLabel,
  scrollFade = true,
  ...props
}: React.ComponentProps<"table"> & {
  /** Accessible name of the horizontal scroll region around the table. */
  scrollLabel: string;
  /**
   * Fade the edge a wide table is cut at, so the cut reads as "more to scroll" rather than
   * clipped text.
   */
  scrollFade?: boolean;
}) {
  const table = (
    <table
      className={cn(
        "w-full caption-bottom in-data-[slot=frame]:border-separate in-data-[slot=frame]:border-spacing-0 text-sm",
        className,
      )}
      data-slot="table"
      {...props}
    />
  );
  return (
    <ScrollArea
      className="relative h-auto w-full min-w-0"
      data-slot="table-container"
      role="region"
      aria-label={scrollLabel}
      scrollFade={scrollFade}
    >
      {table}
    </ScrollArea>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      className={cn(
        "[&_tr]:border-b in-data-[slot=frame]:**:[th]:h-9 in-data-[slot=frame]:*:[tr]:border-none in-data-[slot=frame]:*:[tr]:hover:bg-transparent",
        className,
      )}
      data-slot="table-header"
      {...props}
    />
  );
}

function TableBody({ className, ...props }: React.ComponentProps<"tbody">) {
  return (
    <tbody
      className={cn(
        "relative in-data-[slot=frame]:rounded-xl in-data-[slot=frame]:shadow-xs/5 before:pointer-events-none before:absolute before:inset-px not-in-data-[slot=frame]:before:hidden before:rounded-[calc(var(--radius-xl)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:before:shadow-[0_-1px_--theme(--color-white/8%)] [&_tr:last-child]:border-0 in-data-[slot=frame]:*:[tr]:border-0 in-data-[slot=frame]:*:[tr]:*:[td]:border-b in-data-[slot=frame]:*:[tr]:*:[td]:bg-background in-data-[slot=frame]:*:[tr]:*:[td]:bg-clip-padding in-data-[slot=frame]:*:[tr]:first:*:[td]:first:rounded-ss-xl in-data-[slot=frame]:*:[tr]:*:[td]:first:border-s in-data-[slot=frame]:*:[tr]:first:*:[td]:border-t in-data-[slot=frame]:*:[tr]:last:*:[td]:last:rounded-ee-xl in-data-[slot=frame]:*:[tr]:*:[td]:last:border-e in-data-[slot=frame]:*:[tr]:first:*:[td]:last:rounded-se-xl in-data-[slot=frame]:*:[tr]:last:*:[td]:first:rounded-es-xl in-data-[slot=frame]:*:[tr]:hover:*:[td]:bg-transparent in-data-[slot=frame]:*:[tr]:data-[state=selected]:*:[td]:bg-muted/72",
        className,
      )}
      data-slot="table-body"
      {...props}
    />
  );
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      className={cn(
        "border-t in-data-[slot=frame]:border-none bg-muted/72 in-data-[slot=frame]:bg-transparent font-medium [&>tr]:last:border-b-0 in-data-[slot=frame]:*:[tr]:hover:bg-transparent",
        className,
      )}
      data-slot="table-footer"
      {...props}
    />
  );
}

function TableRow({
  className,
  interactive = false,
  ...props
}: React.ComponentProps<"tr"> & {
  interactive?: boolean;
}) {
  const keyboardPressProps = useKeyboardPress({
    enabled: interactive,
  });

  const defaultProps = {
    className: cn(
      "td-density-row border-b hover:bg-muted/72 in-data-[slot=frame]:hover:bg-transparent data-[state=selected]:bg-muted/72 in-data-[slot=frame]:data-[state=selected]:bg-transparent",
      interactive
        ? "cursor-pointer transition-[color,background-color,border-color,scale] press-feedback [--press-scale:0.99]"
        : "transition-colors",
      className,
    ),
    "data-interactive": interactive ? "" : undefined,
    "data-slot": "table-row",
  };

  return <tr {...mergeProps<"tr">(defaultProps, props, keyboardPressProps)} />;
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      className={cn(
        "h-10 whitespace-nowrap px-2.5 text-left align-middle font-medium text-muted-foreground leading-5 has-[[role=checkbox]]:w-px has-[[role=checkbox]]:pe-0",
        className,
      )}
      data-slot="table-head"
      {...props}
    />
  );
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      className={cn(
        "whitespace-nowrap p-2.5 align-middle leading-5 in-data-[slot=frame]:first:p-[calc(--spacing(2.5)-1px)] in-data-[slot=frame]:last:p-[calc(--spacing(2.5)-1px)] has-[[role=checkbox]]:pe-0",
        className,
      )}
      data-slot="table-cell"
      {...props}
    />
  );
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      className={cn(
        "in-data-[slot=frame]:my-4 mt-4 text-muted-foreground text-sm",
        className,
      )}
      data-slot="table-caption"
      {...props}
    />
  );
}

export {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
};
