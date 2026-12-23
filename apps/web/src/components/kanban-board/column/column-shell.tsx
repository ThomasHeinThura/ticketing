import type { HTMLAttributes, ReactNode } from "react";

/** Kaneo column surface shared by task and canonical work-item controllers. */
export function ColumnShell({
  header,
  children,
  isOver = false,
  className,
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  header: ReactNode;
  children: ReactNode;
  isOver?: boolean;
}) {
  return (
    <div
      {...props}
      className={`group relative flex h-full min-h-0 w-full flex-col rounded-2xl border transition-colors duration-fast ${
        isOver
          ? "border-ring/40 bg-accent/60 shadow-md ring-2 ring-ring/30"
          : "border-transparent bg-muted/65 dark:bg-muted/35"
      }${className ? ` ${className}` : ""}`}
    >
      <div className="shrink-0 px-3 pt-3 pb-2">{header}</div>
      <div
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 pb-2 [-webkit-overflow-scrolling:touch]"
        data-scroll-owner="board-column"
      >
        {children}
      </div>
    </div>
  );
}
