import {
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@taskdesk/ui";
import { MoveHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { ReportCell, ReportColumn } from "@/fetchers/report";
import { cn } from "@/lib/cn";
import { cellText, columnLabel, isInsufficient } from "./report-format";

const NUMERIC = new Set(["number", "percent", "hours", "days", "money"]);

type RowDrillActions = (
  row: Record<string, ReportCell>,
) => Array<{ handle: string; label: string; ariaLabel?: string }>;

/**
 * The table every chart has (`RP-11`) and the main view of a report that is only a table. A row
 * with a drill handle opens the items behind it (`RP-12`).
 */
export function ReportTable({
  columns,
  rows,
  label,
  onDrill,
  rowDrillActions,
}: {
  columns: ReportColumn[];
  rows: Array<Record<string, ReportCell>>;
  /** The accessible name of the table. */
  label: string;
  onDrill?: ((handle: string) => void) | undefined;
  /** A row's drill buttons; one "View items" for its `_drill` handle when omitted. */
  rowDrillActions?: RowDrillActions | undefined;
}) {
  const { t } = useTranslation();
  if (columns.length === 0) return null;
  const actionsFor: RowDrillActions =
    rowDrillActions ??
    ((row) =>
      typeof row._drill === "string"
        ? [{ handle: row._drill, label: t("reports:drill.open") }]
        : []);
  // A share bar behind the first count or percent column, to compare rows at a glance.
  const shareColumn = columns.find(
    (column) => column.kind === "number" || column.kind === "percent",
  );
  const shareMax =
    shareColumn?.kind === "percent"
      ? 100
      : Math.max(
          0,
          ...rows.map((row) => Number(row[shareColumn?.key ?? ""]) || 0),
        );
  return (
    // A wide table scrolls sideways inside its own named, focusable frame, never the page. While
    // it overflows, the cut edge fades and a hint above it says so (shown by CSS from the frame's
    // overflow state, so it follows every resize without a measuring pass).
    <div
      className="group/report-table w-full min-w-0 space-y-2"
      data-slot="report-table"
    >
      <p
        className="hidden items-center gap-1.5 text-muted-foreground text-xs group-has-[[data-slot=scroll-area-viewport][data-has-overflow-x]]/report-table:flex"
        data-testid="table-scroll-hint"
      >
        <MoveHorizontal aria-hidden="true" className="size-3.5 shrink-0" />
        {t("reports:chartScroll.hint", { count: columns.length })}
      </p>
      <Table aria-label={label} scrollLabel={label} scrollFade>
        <TableHeader>
          <TableRow>
            {columns.map((column) => (
              <TableHead
                key={column.key}
                className={NUMERIC.has(column.kind) ? "text-right" : undefined}
              >
                {columnLabel(column, t)}
              </TableHead>
            ))}
            {onDrill ? (
              <TableHead className={rowDrillActions ? "w-52" : "w-28"}>
                <span className="sr-only">{t("reports:drill.column")}</span>
              </TableHead>
            ) : null}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, index) => {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: report rows have no stable id
              <TableRow key={index}>
                {columns.map((column) => {
                  const cell = row[column.key];
                  const share =
                    column === shareColumn &&
                    rows.length > 1 &&
                    typeof cell === "number" &&
                    cell > 0 &&
                    shareMax > 0
                      ? Math.min(100, (cell / shareMax) * 100)
                      : null;
                  return (
                    <TableCell
                      key={column.key}
                      className={cn(
                        NUMERIC.has(column.kind) &&
                          (isInsufficient(cell)
                            ? "text-right text-muted-foreground"
                            : "text-right tabular-nums"),
                        share !== null && "relative",
                      )}
                    >
                      {share === null ? (
                        cellText(cell, column, row, t)
                      ) : (
                        <>
                          <div
                            aria-hidden="true"
                            className="pointer-events-none absolute end-2 bottom-1 h-1 max-w-[calc(100%-1rem)] rounded-full bg-primary/25"
                            style={{ width: `${share}%` }}
                          />
                          <span className="relative">
                            {cellText(cell, column, row, t)}
                          </span>
                        </>
                      )}
                    </TableCell>
                  );
                })}
                {onDrill ? (
                  <TableCell className="text-right">
                    <div className="flex flex-nowrap justify-end gap-1">
                      {actionsFor(row).map((action) => (
                        <Button
                          key={action.handle}
                          size="sm"
                          variant="ghost"
                          aria-label={action.ariaLabel}
                          onClick={() => onDrill(action.handle)}
                        >
                          {action.label}
                        </Button>
                      ))}
                    </div>
                  </TableCell>
                ) : null}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
