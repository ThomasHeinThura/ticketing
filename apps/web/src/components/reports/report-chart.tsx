import { cn, ScrollArea } from "@taskdesk/ui";
import { MoveHorizontal } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ReportChartData } from "@/fetchers/report";
import { useElementWidth } from "@/lib/use-element-width";

/**
 * `RP-11`: charts are inline SVG drawn with design tokens only (`fill-chart-*`, `stroke-border`,
 * `fill-muted-foreground`). Every chart has a table equivalent next to it (the report screen's
 * "Table" tab), so a chart alone is never the only way to read a number. A `null` point is a gap,
 * never a zero (`RP-1`).
 *
 * Fit (product decision, 3 Nov): the chart is drawn at the width of its container, in real pixels, so its
 * text never shrinks. When the categories need more room than the container has, the drawing is
 * wider and scrolls inside its own named frame, with a visible hint; the page never scrolls
 * sideways. Axis labels are never shortened: labels of several words wrap under their bar, and
 * single-word labels (dates, buckets) turn 45 degrees. In a fixed-height frame (a dashboard
 * widget) the plot gives up height so the whole figure fits.
 */

/** Height of the plotting area, in pixels; axis labels add to it. */
export const PLOT_HEIGHT = 260;
/** Width used before the container has been measured (and in tests without layout). */
export const FALLBACK_WIDTH = 640;
const PAD_TOP = 12;
const PAD_RIGHT = 12;
/** Average width of one character of the 10 px axis text, rounded up. */
const CHAR_WIDTH = 6;
/** Height of one line of axis text. */
const LINE_HEIGHT = 14;
const COS_45 = Math.SQRT1_2;
/** Wrapped category labels: the most lines, and the distance between them. */
const MAX_LABEL_LINES = 4;
const WRAP_LINE = 12;
/** The smallest plot a fitted chart shrinks to; below it the frame scrolls instead. */
export const MIN_PLOT_HEIGHT = 80;
/** The scroll hint line and the gap under it. */
const HINT_HEIGHT = 24;
/** Room the frame keeps under a sideways-scrolling drawing for its scrollbar. */
const SCROLLBAR_GUTTER = 10;
/** Legend text (12 px): average character width, line height and the gaps between items. */
const LEGEND_CHAR_WIDTH = 7;
const LEGEND_LINE = 16;
const LEGEND_ROW_GAP = 4;
const LEGEND_ITEM_GAP = 16;
/** The swatch and its gap before the legend text. */
const LEGEND_SWATCH = 16;
/** Horizontal bars: the smallest row pitch before a fixed frame falls back to upright bars. */
const MIN_ROW = 20;
/** Horizontal bars: the shortest value axis before the chart scrolls sideways. */
const MIN_PLOT_WIDTH = 80;
/** Horizontal bars: the widest line of the label column; a longer word breaks. */
const MAX_HORIZONTAL_LABEL_PX = 220;
/** CJK, Hangul and fullwidth characters: about one em wider than Latin text. */
const WIDE_SCRIPT =
  /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/u;

/**
 * Height of a wrapping legend (with the gap above it) in a container `width` pixels wide: items
 * are packed left to right, as the flex-wrap legend lays them out. No legend for one series.
 */
export function legendHeight(labels: readonly string[], width: number): number {
  if (labels.length < 2) return 0;
  let lines = 1;
  let used = 0;
  for (const label of labels) {
    const item = LEGEND_SWATCH + Math.ceil(label.length * LEGEND_CHAR_WIDTH);
    const next = used === 0 ? item : used + LEGEND_ITEM_GAP + item;
    if (used > 0 && next > width) {
      lines += 1;
      used = item;
    } else used = next;
  }
  return 8 + lines * LEGEND_LINE + (lines - 1) * LEGEND_ROW_GAP;
}

export type ChartLayout = {
  /** The drawing's width; more than the container's when it scrolls. */
  width: number;
  height: number;
  /** Height of the plotting area: `PLOT_HEIGHT`, or less to fit a fixed frame. */
  plotHeight: number;
  padLeft: number;
  padBottom: number;
  /** Horizontal room per category. */
  slot: number;
  /** Label every `every`-th category (1 labels all of them). */
  every: number;
  /** Category labels are turned 45 degrees to fit. */
  rotate: boolean;
  /** The drawing is wider than the container and scrolls inside its frame. */
  scrolls: boolean;
  /** Category labels wrapped onto lines under their bar, or `null` (upright or turned). */
  lines: string[][] | null;
};

/**
 * `label` broken at spaces into lines of at most `maxChars` characters. A word longer than the
 * line stays whole on its own line: a label is never cut.
 */
export function wrapLabel(label: string, maxChars: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of label.split(/\s+/u).filter(Boolean)) {
    const next = current ? `${current} ${word}` : word;
    if (current && next.length > maxChars) {
      lines.push(current);
      current = word;
    } else current = next;
  }
  if (current) lines.push(current);
  return lines.length ? lines : [label];
}

/** Estimated width of a line of axis text, in pixels. */
export function textWidth(text: string): number {
  return Math.ceil(text.length * CHAR_WIDTH);
}

let measureContext: CanvasRenderingContext2D | null | undefined;

/** The browser's own width of the axis font; 0 where there is no canvas (tests, server). */
function measuredWidth(text: string): number {
  if (measureContext === undefined) {
    measureContext =
      typeof CanvasRenderingContext2D === "undefined"
        ? null
        : document.createElement("canvas").getContext("2d");
    if (measureContext)
      measureContext.font = '10px "Geist Variable", "Geist", sans-serif';
  }
  return measureContext
    ? Math.ceil(measureContext.measureText(text).width) + 4
    : 0;
}

/**
 * A width the horizontal label column can rely on: `textWidth`'s average is too narrow for
 * capitals and CJK, which would push a label off the drawing's left edge.
 */
export function horizontalTextWidth(text: string): number {
  let estimate = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) > 0xffff || WIDE_SCRIPT.test(char))
      estimate += 11;
    else if (/[MW@%#]/u.test(char)) estimate += 10;
    else estimate += /\p{Lu}/u.test(char) ? 7.5 : 6.5;
  }
  return Math.max(Math.ceil(estimate), measuredWidth(text));
}

let segmenter: Intl.Segmenter | undefined;

/** Characters as read: a conjunct, combining mark or joined emoji is never split. */
function graphemes(text: string): string[] {
  let parts: string[];
  if (typeof Intl.Segmenter === "function") {
    segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
    parts = Array.from(segmenter.segment(text), (part) => part.segment);
  } else parts = [...text];
  // Some marks (Burmese U+102C, U+1038) are clusters of their own to the segmenter.
  return parts.reduce<string[]>((joined, part) => {
    if (joined.length && /^\p{M}/u.test(part))
      joined[joined.length - 1] += part;
    else joined.push(part);
    return joined;
  }, []);
}

/** `wrapLabel` by pixel width, breaking a word wider than a whole line. Nothing is cut off. */
function wrapToWidth(label: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of label.split(/\s+/u).filter(Boolean)) {
    const next = current ? `${current} ${word}` : word;
    if (horizontalTextWidth(next) <= maxWidth) {
      current = next;
      continue;
    }
    if (current) lines.push(current);
    current = "";
    for (const char of graphemes(word)) {
      if (current && horizontalTextWidth(current + char) > maxWidth) {
        lines.push(current);
        current = char;
      } else current += char;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [label];
}

/**
 * Where everything goes for a chart in a container `containerWidth` pixels wide. Pure, so the
 * fit rules are unit-tested without a browser.
 */
export function chartLayout({
  containerWidth,
  categories,
  seriesCount,
  type,
  tickLabels,
  fitHeight,
  legendLabels = [],
}: {
  containerWidth: number;
  categories: readonly string[];
  seriesCount: number;
  type: ReportChartData["type"];
  tickLabels: readonly string[];
  /** The whole figure must fit this height (a dashboard widget); unbounded when omitted. */
  fitHeight?: number | undefined;
  /** The legend's entries (shown when there is more than one series). */
  legendLabels?: readonly string[];
}): ChartLayout {
  const count = Math.max(1, categories.length);
  const container = Math.max(0, Math.floor(containerWidth));
  // Bars need room to stay distinguishable; points need less.
  const minSlot =
    type === "bar" ? Math.max(20, Math.max(1, seriesCount) * 8 + 8) : 16;
  const axisWidth = Math.max(
    32,
    ...tickLabels.map((label) => textWidth(label) + 10),
  );
  const longest = Math.max(0, ...categories.map(textWidth));

  const place = (padLeft: number) => {
    const natural = (container - padLeft - PAD_RIGHT) / count;
    const scrolls = natural < minSlot;
    return { slot: scrolls ? minSlot : natural, scrolls };
  };
  // In a fixed-height frame (a dashboard widget) the plot gives up height so the whole figure,
  // labels, hint and legend included, fits without scrolling or a fade over the labels.
  const finish = (
    placed: Omit<ChartLayout, "width" | "height" | "plotHeight">,
  ): ChartLayout => {
    const width = placed.scrolls
      ? Math.ceil(placed.padLeft + PAD_RIGHT + placed.slot * count)
      : Math.max(container, placed.padLeft + PAD_RIGHT + count);
    const reserved =
      (placed.scrolls ? HINT_HEIGHT + SCROLLBAR_GUTTER : 0) +
      legendHeight(legendLabels, container);
    const plotHeight =
      fitHeight === undefined
        ? PLOT_HEIGHT
        : Math.min(
            PLOT_HEIGHT,
            Math.max(
              MIN_PLOT_HEIGHT,
              Math.floor(fitHeight - PAD_TOP - placed.padBottom - reserved),
            ),
          );
    return {
      ...placed,
      width,
      height: PAD_TOP + plotHeight + placed.padBottom,
      plotHeight,
    };
  };
  let padLeft = axisWidth;
  let { slot, scrolls } = place(padLeft);
  // Labels of several words ("Infrastructure managed services platform") wrap under their bar;
  // the slot widens to the longest word if it must, and the chart then scrolls sideways.
  // Single-word labels (dates, buckets) that do not fit are turned instead.
  if (longest + 6 > slot && categories.some((label) => label.includes(" "))) {
    const longestWord = Math.max(
      0,
      ...categories.flatMap((label) => label.split(/\s+/u).map(textWidth)),
    );
    const wrapSlot = Math.max(slot, longestWord + 6);
    const lines = categories.map((label) =>
      wrapLabel(label, Math.floor((wrapSlot - 6) / CHAR_WIDTH)),
    );
    const most = Math.max(1, ...lines.map((label) => label.length));
    if (most <= MAX_LABEL_LINES) {
      const widened = wrapSlot > slot;
      const drawn = widened ? wrapSlot : slot;
      return finish({
        padLeft,
        slot: drawn,
        scrolls: scrolls || widened,
        every: 1,
        rotate: false,
        lines,
        padBottom: LINE_HEIGHT + (most - 1) * WRAP_LINE + 14,
      });
    }
  }
  let rotate = longest + 6 > slot;
  // The first rotated label reaches left of its category by its own width times cos 45, plus the
  // turned height of the text. Widening the left edge narrows every slot a little, so settle it
  // over a few rounds (each round moves the edge by at most 1/(2 x categories) of the last).
  for (let round = 0; rotate && round < 8; round += 1) {
    const reach = Math.ceil(longest * COS_45 - slot / 2 + 10);
    if (reach <= padLeft) break;
    padLeft = reach;
    ({ slot, scrolls } = place(padLeft));
    rotate = longest + 6 > slot;
  }
  return finish({
    padLeft,
    slot,
    scrolls,
    every: rotate ? Math.max(1, Math.ceil(LINE_HEIGHT / slot)) : 1,
    rotate,
    lines: null,
    padBottom: rotate
      ? Math.ceil(longest * COS_45 + LINE_HEIGHT * COS_45 + 12)
      : LINE_HEIGHT + 14,
  });
}

export type HorizontalChartLayout = {
  width: number;
  height: number;
  plotWidth: number;
  padLeft: number;
  padTop: number;
  /** Vertical room per category. */
  rowHeight: number;
  /** Category labels wrapped to the label column; never shortened. */
  lines: string[][];
  scrolls: boolean;
  /** Every row fits the fixed frame (always true without one). */
  fits: boolean;
};

/**
 * Where everything goes when categories run down the side (`display: "horizontal"`). The label
 * column takes at most 40% of the container unless a single word needs more, up to
 * `MAX_HORIZONTAL_LABEL_PX`; rows grow to hold wrapped labels. Like `chartLayout`.
 */
export function horizontalChartLayout({
  containerWidth,
  categories,
  seriesCount,
  valueLabels,
  hasTarget = false,
  fitHeight,
  legendLabels = [],
}: {
  containerWidth: number;
  categories: readonly string[];
  /** Bars side by side in one row (1 when stacked). */
  seriesCount: number;
  /** Axis ticks and value labels, so the right margin holds the longest. */
  valueLabels: readonly string[];
  /** Room above the rows for the target line's label. */
  hasTarget?: boolean;
  fitHeight?: number | undefined;
  legendLabels?: readonly string[];
}): HorizontalChartLayout {
  const count = Math.max(1, categories.length);
  const container = Math.max(0, Math.floor(containerWidth));
  const longestWord = Math.max(
    0,
    ...categories.flatMap((label) =>
      label.split(/\s+/u).map(horizontalTextWidth),
    ),
  );
  const column = Math.min(
    MAX_HORIZONTAL_LABEL_PX,
    Math.max(longestWord, Math.floor(container * 0.4) - 14),
  );
  const lines = categories.map((label) => wrapToWidth(label, column));
  const padLeft = Math.max(
    32,
    ...lines.flat().map((line) => horizontalTextWidth(line) + 14),
  );
  const most = Math.max(1, ...lines.map((label) => label.length));
  const padRight = Math.max(
    PAD_RIGHT,
    ...valueLabels.map((label) => textWidth(label) + 8),
  );
  const plotWidth = Math.max(MIN_PLOT_WIDTH, container - padLeft - padRight);
  const width = padLeft + plotWidth + padRight;
  const scrolls = width > container;
  const padTop = hasTarget ? 18 : 8;
  const padBottom = LINE_HEIGHT + 8;
  const wrapped = most * WRAP_LINE + 4;
  const least = Math.max(MIN_ROW, wrapped, seriesCount * 6 + 8);
  let rowHeight = Math.max(28, wrapped + 4, seriesCount * 12 + 8);
  if (fitHeight !== undefined) {
    const reserved =
      (scrolls ? HINT_HEIGHT + SCROLLBAR_GUTTER : 0) +
      legendHeight(legendLabels, container);
    rowHeight = Math.min(
      rowHeight,
      Math.floor((fitHeight - padTop - padBottom - reserved) / count),
    );
  }
  const fits = rowHeight >= least;
  rowHeight = Math.max(least, rowHeight);
  return {
    width,
    height: padTop + rowHeight * count + padBottom,
    plotWidth,
    padLeft,
    padTop,
    rowHeight,
    lines,
    scrolls,
    fits,
  };
}

const SERIES_CLASSES = [
  { fill: "fill-chart-1", stroke: "stroke-chart-1", swatch: "bg-chart-1" },
  { fill: "fill-chart-2", stroke: "stroke-chart-2", swatch: "bg-chart-2" },
  { fill: "fill-chart-3", stroke: "stroke-chart-3", swatch: "bg-chart-3" },
  { fill: "fill-chart-4", stroke: "stroke-chart-4", swatch: "bg-chart-4" },
  { fill: "fill-chart-5", stroke: "stroke-chart-5", swatch: "bg-chart-5" },
] as const;

/** A readable axis maximum above `value`: 1, 2, 2.5, 5 or 10 times a power of ten. */
export function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (value <= step * exponent) return step * exponent;
  }
  return 10 * exponent;
}

/**
 * Whole-number axis ticks for counts: a step of 1, 2 or 5 times a power of ten, at most four
 * intervals, topped by a tick at or above `peak`. Zero or no data gives 0 and 1.
 */
export function integerTicks(peak: number): number[] {
  const top = Number.isFinite(peak) ? Math.ceil(peak) : 0;
  if (top <= 0) return [0, 1];
  const exponent = 10 ** Math.max(0, Math.floor(Math.log10(top / 4)));
  const step =
    [1, 2, 5, 10].map((m) => m * exponent).find((st) => top / st <= 4) ??
    10 * exponent;
  return Array.from(
    { length: Math.ceil(top / step) + 1 },
    (_, index) => index * step,
  );
}

/** Runs of consecutive non-null points: a gap in the data breaks the line. */
export function lineSegments(
  values: ReadonlyArray<number | null>,
): Array<Array<{ index: number; value: number }>> {
  const segments: Array<Array<{ index: number; value: number }>> = [];
  let current: Array<{ index: number; value: number }> = [];
  values.forEach((value, index) => {
    if (value === null) {
      if (current.length) segments.push(current);
      current = [];
    } else current.push({ index, value });
  });
  if (current.length) segments.push(current);
  return segments;
}

export function formatChartValue(
  value: number,
  unit: ReportChartData["unit"],
): string {
  if (unit === "percent") return `${value}%`;
  if (unit === "hours") return `${value} h`;
  if (unit === "days") return `${value} d`;
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** The i18n key part of a server-sent series label ("8-30 days" becomes "8_30_days"). */
export function seriesKey(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function seriesClasses(index: number) {
  return SERIES_CLASSES[index % SERIES_CLASSES.length] ?? SERIES_CLASSES[0];
}

export function ReportChart({
  chart,
  label,
  className,
  fitHeight,
  getMarkHandle,
  onMarkDrill,
}: {
  chart: ReportChartData;
  /** The accessible name: what the chart shows. */
  label: string;
  className?: string;
  /** Fit the whole figure into this height (a dashboard widget); natural height when omitted. */
  fitHeight?: number | undefined;
  /** The drill handle behind one mark, or `null` when the items API cannot list exactly it. */
  getMarkHandle?:
    | ((categoryIndex: number, seriesKey: string) => string | null)
    | undefined;
  /** A pointer shortcut only: the table next to the chart offers the same drill by keyboard. */
  onMarkDrill?: ((handle: string) => void) | undefined;
}) {
  const { t } = useTranslation();
  const { width: measured, measureRef } = useElementWidth();
  const [hover, setHover] = useState<{
    category: number;
    series: number;
  } | null>(null);
  // Series labels are English strings from the server; known ones are translated and an unknown
  // one (an organisation name, a priority) keeps its own text.
  const seriesLabel = (series: { label: string }) =>
    t(`reports:series.${seriesKey(series.label)}`, {
      defaultValue: series.label,
    });
  const bar = chart.type === "bar";
  const stacked = bar && chart.display === "stacked";
  const target = chart.targetLine;
  const sum = (values: ReadonlyArray<number | null | undefined>) =>
    values.reduce<number>((total, value) => total + (value ?? 0), 0);
  const totals = chart.categories.map((_, index) =>
    sum(chart.series.map((series) => series.values[index])),
  );
  const present = chart.series.flatMap((series) =>
    series.values.filter((value): value is number => value !== null),
  );
  const peak = Math.max(
    0,
    ...(stacked ? totals : present),
    ...(target ? [target.value] : []),
  );
  const ticks =
    chart.unit === "count"
      ? integerTicks(peak)
      : [0, 0.25, 0.5, 0.75, 1].map((fraction) => fraction * niceMax(peak));
  const max = ticks[ticks.length - 1] ?? 1;
  const tickText = (tick: number) =>
    formatChartValue(Math.round(tick * 10) / 10, chart.unit);
  const valueText = (value: number) => formatChartValue(value, chart.unit);
  const containerWidth = measured ?? FALLBACK_WIDTH;
  const perSlot = stacked ? 1 : chart.series.length;
  const legendLabels = chart.series.map(seriesLabel);
  const sideways =
    bar && chart.display === "horizontal"
      ? horizontalChartLayout({
          containerWidth,
          categories: chart.categories,
          seriesCount: perSlot,
          valueLabels: [
            ...ticks.map(tickText),
            ...(stacked ? totals : present).map(valueText),
          ],
          hasTarget: Boolean(target),
          fitHeight,
          legendLabels,
        })
      : null;
  // A fixed frame too short for the rows gets upright bars, which shrink to fit.
  const horizontal = sideways?.fits ? sideways : null;
  const upright = horizontal
    ? null
    : chartLayout({
        containerWidth,
        categories: chart.categories,
        seriesCount: perSlot,
        type: chart.type,
        tickLabels: ticks.map(tickText),
        fitHeight,
        legendLabels,
      });
  const { width, height, padLeft, scrolls } = (horizontal ?? upright) as {
    width: number;
    height: number;
    padLeft: number;
    scrolls: boolean;
  };

  const markProps = (category: number, series: number) => {
    const handle =
      getMarkHandle && onMarkDrill
        ? getMarkHandle(category, chart.series[series]?.key ?? "")
        : null;
    return {
      className: cn(
        seriesClasses(series).fill,
        handle !== null && "cursor-pointer",
      ),
      onMouseEnter: () => setHover({ category, series }),
      onMouseLeave: () => setHover(null),
      ...(handle !== null ? { onClick: () => onMarkDrill?.(handle) } : {}),
    };
  };
  const title = (series: number, category: number, value: number) => (
    <title>
      {`${legendLabels[series]}, ${chart.categories[category]}: ${valueText(value)}`}
    </title>
  );
  /** The sum of the series drawn below `series` in a stacked category. */
  const below = (series: number, category: number) =>
    sum(chart.series.slice(0, series).map((entry) => entry.values[category]));
  const isTop = (series: number, category: number) =>
    chart.series.slice(series + 1).every((entry) => !entry.values[category]);

  function uprightChart(layout: ChartLayout) {
    const { plotHeight, slot, every, rotate, lines } = layout;
    const plotBottom = PAD_TOP + plotHeight;
    const y = (value: number) => plotBottom - (value / max) * plotHeight;
    const groupWidth = Math.min(slot * 0.8, 72);
    const barWidth = groupWidth / Math.max(1, perSlot);
    const centre = (index: number) => padLeft + slot * index + slot / 2;
    const targetY = target ? y(target.value) : 0;
    return (
      <>
        {ticks.map((tick) => (
          <g key={tick}>
            <line
              x1={padLeft}
              x2={width - PAD_RIGHT}
              y1={y(tick)}
              y2={y(tick)}
              className="stroke-border"
              strokeWidth={1}
            />
            <text
              x={padLeft - 6}
              y={y(tick)}
              textAnchor="end"
              dominantBaseline="middle"
              className="fill-muted-foreground text-[10px]"
            >
              {tickText(tick)}
            </text>
          </g>
        ))}
        {chart.categories.map((category, index) =>
          index % every === 0 ? (
            <text
              // biome-ignore lint/suspicious/noArrayIndexKey: categories are positional and may repeat
              key={`${category}-${index}`}
              x={centre(index)}
              y={plotBottom + 14}
              textAnchor={rotate ? "end" : "middle"}
              transform={
                rotate
                  ? `rotate(-45 ${centre(index)} ${plotBottom + 14})`
                  : undefined
              }
              className="fill-muted-foreground text-[10px]"
            >
              {lines?.[index]
                ? lines[index].map((line, lineIndex) => (
                    <tspan
                      // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
                      key={lineIndex}
                      x={centre(index)}
                      dy={lineIndex === 0 ? 0 : WRAP_LINE}
                    >
                      {line}
                    </tspan>
                  ))
                : category}
            </text>
          ) : null,
        )}
        {bar
          ? chart.series.map((series, seriesIndex) =>
              series.values.map((value, index) => {
                if (value === null) return null;
                const x =
                  padLeft +
                  slot * index +
                  (slot - groupWidth) / 2 +
                  (stacked ? 0 : barWidth * seriesIndex);
                const base = stacked ? below(seriesIndex, index) : 0;
                const top = y(base + value);
                const mark = Math.max(1, barWidth - 2);
                const text = valueText(value);
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: positional marks
                  <g key={`${series.key}-${index}`}>
                    <rect
                      x={x}
                      y={top}
                      width={mark}
                      height={Math.max(0, y(base) - top)}
                      rx={stacked && !isTop(seriesIndex, index) ? 0 : 3}
                      {...markProps(index, seriesIndex)}
                    >
                      {title(seriesIndex, index, value)}
                    </rect>
                    {/* Skipped when it would not fit over its bar; the table has every value. */}
                    {!stacked && textWidth(text) <= barWidth ? (
                      // biome-ignore lint/a11y/noAriaHiddenOnFocusable: SVG text is not focusable; the table and hover title carry the value
                      <text
                        x={x + mark / 2}
                        y={top - 4}
                        textAnchor="middle"
                        aria-hidden="true"
                        data-testid="bar-value"
                        className="fill-foreground text-[10px] tabular-nums"
                      >
                        {text}
                      </text>
                    ) : null}
                  </g>
                );
              }),
            )
          : chart.series.map((series, seriesIndex) => (
              <g key={series.key}>
                {lineSegments(series.values).map((segment) => (
                  <polyline
                    key={`${series.key}-${segment[0]?.index}`}
                    fill="none"
                    strokeWidth={2}
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    className={seriesClasses(seriesIndex).stroke}
                    points={segment
                      .map(
                        (point) => `${centre(point.index)},${y(point.value)}`,
                      )
                      .join(" ")}
                  />
                ))}
                {series.values.map((value, index) =>
                  value === null ? null : (
                    <circle
                      // biome-ignore lint/suspicious/noArrayIndexKey: positional marks
                      key={`${series.key}-${index}`}
                      cx={centre(index)}
                      cy={y(value)}
                      r={hover?.category === index ? 4.5 : 3}
                      {...markProps(index, seriesIndex)}
                    >
                      {title(seriesIndex, index, value)}
                    </circle>
                  ),
                )}
              </g>
            ))}
        {stacked
          ? totals.map((total, index) =>
              total > 0 && textWidth(valueText(total)) <= slot ? (
                // biome-ignore lint/a11y/noAriaHiddenOnFocusable: SVG text is not focusable; the table carries the total
                <text
                  // biome-ignore lint/suspicious/noArrayIndexKey: positional labels
                  key={index}
                  x={centre(index)}
                  y={y(total) - 4}
                  textAnchor="middle"
                  aria-hidden="true"
                  data-testid="bar-total"
                  className="fill-foreground text-[10px] tabular-nums"
                >
                  {valueText(total)}
                </text>
              ) : null,
            )
          : null}
        {target ? (
          <g data-testid="chart-target-line">
            {/* The label comes first, so it never reads as an axis tick (a text after a line). */}
            <text
              x={width - PAD_RIGHT}
              y={targetY < PAD_TOP + 12 ? targetY + 12 : targetY - 4}
              textAnchor="end"
              className="fill-muted-foreground text-[10px]"
            >
              {target.label}
            </text>
            <line
              x1={padLeft}
              x2={width - PAD_RIGHT}
              y1={targetY}
              y2={targetY}
              strokeDasharray="4 3"
              className="stroke-muted-foreground"
            />
          </g>
        ) : null}
      </>
    );
  }

  function sidewaysChart(layout: HorizontalChartLayout) {
    const { plotWidth, padTop, rowHeight, lines } = layout;
    const plotBottom = padTop + rowHeight * chart.categories.length;
    const x = (value: number) => padLeft + (value / max) * plotWidth;
    const bar = Math.min((rowHeight * 0.8) / Math.max(1, perSlot), 18);
    const middle = (index: number) =>
      padTop + rowHeight * index + rowHeight / 2;
    const targetX = target ? x(target.value) : 0;
    return (
      <>
        {ticks.map((tick) => (
          <g key={tick}>
            <line
              x1={x(tick)}
              x2={x(tick)}
              y1={padTop}
              y2={plotBottom}
              className="stroke-border"
              strokeWidth={1}
            />
            <text
              x={x(tick)}
              y={plotBottom + 14}
              textAnchor="middle"
              className="fill-muted-foreground text-[10px]"
            >
              {tickText(tick)}
            </text>
          </g>
        ))}
        {chart.categories.map((category, index) => (
          <text
            // biome-ignore lint/suspicious/noArrayIndexKey: categories are positional and may repeat
            key={`${category}-${index}`}
            x={padLeft - 8}
            y={
              middle(index) -
              (((lines[index]?.length ?? 1) - 1) * WRAP_LINE) / 2
            }
            textAnchor="end"
            dominantBaseline="middle"
            className="fill-muted-foreground text-[10px]"
          >
            {lines[index]?.map((line, lineIndex) => (
              <tspan
                // biome-ignore lint/suspicious/noArrayIndexKey: lines are positional
                key={lineIndex}
                x={padLeft - 8}
                dy={lineIndex === 0 ? 0 : WRAP_LINE}
              >
                {line}
              </tspan>
            ))}
          </text>
        ))}
        {chart.series.map((series, seriesIndex) =>
          series.values.map((value, index) => {
            if (value === null) return null;
            const base = stacked ? below(seriesIndex, index) : 0;
            const top =
              middle(index) -
              (bar * perSlot) / 2 +
              (stacked ? 0 : bar * seriesIndex);
            const thickness = Math.max(1, bar - 2);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: positional marks
              <g key={`${series.key}-${index}`}>
                <rect
                  x={x(base)}
                  y={top + 1}
                  width={Math.max(0, x(base + value) - x(base))}
                  height={thickness}
                  rx={stacked && !isTop(seriesIndex, index) ? 0 : 3}
                  {...markProps(index, seriesIndex)}
                >
                  {title(seriesIndex, index, value)}
                </rect>
                {!stacked && bar >= 10 ? (
                  // biome-ignore lint/a11y/noAriaHiddenOnFocusable: SVG text is not focusable; the table and hover title carry the value
                  <text
                    x={x(value) + 4}
                    y={top + bar / 2}
                    dominantBaseline="middle"
                    aria-hidden="true"
                    data-testid="bar-value"
                    className="fill-foreground text-[10px] tabular-nums"
                  >
                    {valueText(value)}
                  </text>
                ) : null}
              </g>
            );
          }),
        )}
        {stacked
          ? totals.map((total, index) =>
              total > 0 ? (
                // biome-ignore lint/a11y/noAriaHiddenOnFocusable: SVG text is not focusable; the table carries the total
                <text
                  // biome-ignore lint/suspicious/noArrayIndexKey: positional labels
                  key={index}
                  x={x(total) + 4}
                  y={middle(index)}
                  dominantBaseline="middle"
                  aria-hidden="true"
                  data-testid="bar-total"
                  className="fill-foreground text-[10px] tabular-nums"
                >
                  {valueText(total)}
                </text>
              ) : null,
            )
          : null}
        {target ? (
          <g data-testid="chart-target-line">
            <text
              x={targetX}
              y={12}
              textAnchor={
                targetX + textWidth(target.label) / 2 > width ? "end" : "middle"
              }
              className="fill-muted-foreground text-[10px]"
            >
              {target.label}
            </text>
            <line
              x1={targetX}
              x2={targetX}
              y1={padTop}
              y2={plotBottom}
              strokeDasharray="4 3"
              className="stroke-muted-foreground"
            />
          </g>
        ) : null}
      </>
    );
  }

  const hovered = (() => {
    if (!hover) return null;
    const series = chart.series[hover.series];
    const value = series?.values[hover.category];
    if (!series || value === null || value === undefined) return null;
    // Only a stacked bar is part of a whole: its own category's stack.
    const whole = stacked ? (totals[hover.category] ?? 0) : 0;
    return {
      text: `${chart.categories[hover.category]} · ${legendLabels[hover.series]}: ${valueText(value)}`,
      share:
        chart.unit !== "percent" && whole > 0
          ? Math.round((value / whole) * 100)
          : null,
    };
  })();

  return (
    <figure className={cn("relative w-full min-w-0 space-y-2", className)}>
      {/* Laid over the figure (first, so it takes no space), so hovering never moves the page or grows a fixed widget. */}
      <p
        className={cn(
          "pointer-events-none absolute end-0 top-0 max-w-full rounded-md border border-border bg-popover px-2 py-1 text-popover-foreground text-xs/4.5 tabular-nums shadow-sm",
          !hovered && "hidden",
        )}
        data-testid="chart-hover-readout"
      >
        {hovered ? (
          <>
            {hovered.text}
            {hovered.share === null ? null : (
              <span className="text-muted-foreground">
                {" · "}
                {t("reports:chart.share", { share: hovered.share })}
              </span>
            )}
          </>
        ) : null}
      </p>
      {scrolls ? (
        <p
          className="flex items-center gap-1.5 text-muted-foreground text-xs"
          data-testid="chart-scroll-hint"
        >
          <MoveHorizontal aria-hidden="true" className="size-3.5 shrink-0" />
          {t("reports:chartScroll.hint", { count: chart.categories.length })}
        </p>
      ) : null}
      <div
        ref={measureRef}
        className="w-full min-w-0"
        data-slot="chart-frame"
        // Named as a region only while it scrolls, so a fitting chart adds no landmark.
        {...(scrolls
          ? {
              role: "region",
              "aria-label": t("reports:chartScroll.region", { label }),
            }
          : {})}
      >
        <ScrollArea className="h-auto" scrollFade scrollbarGutter>
          <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={label}
            className="block"
          >
            {horizontal
              ? sidewaysChart(horizontal)
              : uprightChart(upright as ChartLayout)}
          </svg>
        </ScrollArea>
      </div>
      {chart.series.length > 1 ? (
        <figcaption className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground text-xs">
          {chart.series.map((series, index) => (
            <span key={series.key} className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className={cn(
                  "size-2.5 shrink-0 rounded-sm",
                  seriesClasses(index).swatch,
                )}
              />
              {legendLabels[index]}
            </span>
          ))}
        </figcaption>
      ) : null}
    </figure>
  );
}
