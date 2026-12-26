import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReportChartData } from "@/fetchers/report";
import {
  chartLayout,
  FALLBACK_WIDTH,
  formatChartValue,
  horizontalChartLayout,
  horizontalTextWidth,
  integerTicks,
  legendHeight,
  lineSegments,
  MIN_PLOT_HEIGHT,
  niceMax,
  PLOT_HEIGHT,
  ReportChart,
  textWidth,
  wrapLabel,
} from "./report-chart";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options && "share" in options) return `${key} ${options.share}`;
      return (options?.defaultValue as string | undefined) ?? key;
    },
  }),
}));

afterEach(cleanup);

describe("chart maths", () => {
  it("picks a readable axis maximum", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(10)).toBe(10);
    expect(niceMax(11)).toBe(20);
    expect(niceMax(23)).toBe(25);
    expect(niceMax(0.3)).toBe(0.5);
    expect(niceMax(Number.NaN)).toBe(1);
  });

  it("builds whole-number ticks for counts, never 1.3 or 3.8", () => {
    expect(integerTicks(5)).toEqual([0, 2, 4, 6]);
    expect(integerTicks(3)).toEqual([0, 1, 2, 3]);
    expect(integerTicks(7)).toEqual([0, 2, 4, 6, 8]);
    expect(integerTicks(1)).toEqual([0, 1]);
    expect(integerTicks(23)).toEqual([0, 10, 20, 30]);
    expect(integerTicks(0)).toEqual([0, 1]);
    expect(integerTicks(Number.NaN)).toEqual([0, 1]);
    for (const peak of [1, 2, 3, 5, 9, 13, 99, 101, 1234]) {
      const ticks = integerTicks(peak);
      expect(ticks.every(Number.isInteger)).toBe(true);
      expect(ticks.at(-1)).toBeGreaterThanOrEqual(peak);
      expect(ticks.length).toBeLessThanOrEqual(5);
    }
  });

  it("breaks a line at a gap and never draws a gap as zero (RP-1)", () => {
    expect(lineSegments([1, 2, null, 3, null, null, 4, 5])).toEqual([
      [
        { index: 0, value: 1 },
        { index: 1, value: 2 },
      ],
      [{ index: 3, value: 3 }],
      [
        { index: 6, value: 4 },
        { index: 7, value: 5 },
      ],
    ]);
    expect(lineSegments([null, null])).toEqual([]);
  });

  it("formats values by unit", () => {
    expect(formatChartValue(87.5, "percent")).toBe("87.5%");
    expect(formatChartValue(3.5, "hours")).toBe("3.5 h");
    expect(formatChartValue(4, "count")).toBe("4");
  });
});

describe("chart fit (3 Nov)", () => {
  const weeks = Array.from(
    { length: 26 },
    (_, index) =>
      `2026-${String(4 + Math.floor(index / 4)).padStart(2, "0")}-0${(index % 4) + 1}`,
  );
  const ticks = ["0", "5", "10", "15", "20"];

  it("fills a wide container without scrolling, labels upright", () => {
    const layout = chartLayout({
      containerWidth: 900,
      categories: ["Mon", "Tue", "Wed"],
      seriesCount: 2,
      type: "bar",
      tickLabels: ticks,
    });
    expect(layout).toMatchObject({
      width: 900,
      scrolls: false,
      rotate: false,
      every: 1,
    });
    expect(layout.height).toBe(12 + PLOT_HEIGHT + layout.padBottom);
  });

  it("scrolls inside its frame when there are more bars than room, never squeezing them", () => {
    const layout = chartLayout({
      containerWidth: 310,
      categories: weeks,
      seriesCount: 1,
      type: "bar",
      tickLabels: ticks,
    });
    expect(layout.scrolls).toBe(true);
    expect(layout.slot).toBe(20);
    expect(layout.width).toBeGreaterThan(310);
    expect(layout.width).toBe(
      Math.ceil(layout.padLeft + 12 + layout.slot * weeks.length),
    );
  });

  it("gives each series in a bar group room of its own", () => {
    const layout = chartLayout({
      containerWidth: 200,
      categories: weeks,
      seriesCount: 3,
      type: "bar",
      tickLabels: ticks,
    });
    expect(layout.slot).toBe(32);
  });

  it("wraps labels of several words under their bar instead of cutting them", () => {
    const long = "Infrastructure managed services platform";
    const layout = chartLayout({
      containerWidth: 500,
      categories: [long, "Help Desk", "Network", "Finance"],
      seriesCount: 3,
      type: "bar",
      tickLabels: ticks,
    });
    expect(layout.rotate).toBe(false);
    expect(layout.scrolls).toBe(false);
    expect(layout.lines?.[0]?.join(" ")).toBe(long);
    expect(layout.lines?.[1]).toEqual(["Help Desk"]);
    // Three wrapped lines (18 characters fit a 114 px slot): the bottom padding holds them.
    expect(layout.lines?.[0]).toEqual([
      "Infrastructure",
      "managed services",
      "platform",
    ]);
    expect(layout.padBottom).toBe(14 + 2 * 12 + 14);
  });

  it("widens the slot to the longest word and scrolls when a narrow frame cannot wrap", () => {
    const layout = chartLayout({
      containerWidth: 260,
      categories: [
        "Infrastructure managed services platform",
        "Help Desk",
        "Network",
        "Finance",
      ],
      seriesCount: 1,
      type: "bar",
      tickLabels: ticks,
    });
    expect(layout.scrolls).toBe(true);
    expect(layout.slot).toBe(textWidth("Infrastructure") + 6);
    expect(layout.lines?.[0]).toEqual([
      "Infrastructure",
      "managed",
      "services",
      "platform",
    ]);
  });

  it("keeps an over-long word whole on its own line", () => {
    expect(wrapLabel("Supercalifragilistic expialidocious", 6)).toEqual([
      "Supercalifragilistic",
      "expialidocious",
    ]);
    expect(wrapLabel("Help Desk", 20)).toEqual(["Help Desk"]);
  });

  it("turns single-word labels that do not fit their slot, and makes room below and to the left", () => {
    const long = "Infrastructure-managed-services-platform";
    const layout = chartLayout({
      containerWidth: 400,
      categories: [long, "Help-Desk", "Network", "Finance"],
      seriesCount: 1,
      type: "bar",
      tickLabels: ticks,
    });
    expect(layout.rotate).toBe(true);
    // The turned label's drop is its width times cos 45, so the bottom padding holds it.
    expect(layout.padBottom).toBeGreaterThanOrEqual(
      Math.ceil(textWidth(long) * Math.SQRT1_2),
    );
    // The first label's left end stays inside the drawing.
    expect(
      layout.padLeft + layout.slot / 2 - textWidth(long) * Math.SQRT1_2,
    ).toBeGreaterThanOrEqual(0);
  });

  it("turns dense labels and still labels every category", () => {
    const dense = chartLayout({
      containerWidth: 300,
      categories: weeks,
      seriesCount: 1,
      type: "line",
      tickLabels: ticks,
    });
    expect(dense.rotate).toBe(true);
    expect(dense.slot).toBe(16);
    expect(dense.every).toBe(1);
    const roomy = chartLayout({
      containerWidth: 2000,
      categories: weeks,
      seriesCount: 1,
      type: "line",
      tickLabels: ticks,
    });
    expect(roomy.rotate).toBe(false);
    expect(roomy.every).toBe(1);
  });

  it("shrinks the plot to fit a widget's height, labels, hint and legend included", () => {
    const legend = ["Met", "Missed", "Paused for the customer"];
    const free = chartLayout({
      containerWidth: 500,
      categories: weeks,
      seriesCount: 3,
      type: "bar",
      tickLabels: ticks,
      legendLabels: legend,
    });
    expect(free.plotHeight).toBe(PLOT_HEIGHT);
    const fitted = chartLayout({
      containerWidth: 500,
      categories: weeks,
      seriesCount: 3,
      type: "bar",
      tickLabels: ticks,
      legendLabels: legend,
      fitHeight: 280,
    });
    expect(fitted.scrolls).toBe(true);
    // 24 for the hint, 10 for the scrollbar, the one-line legend, the drawing: all within 280.
    expect(
      fitted.height + 24 + 10 + legendHeight(legend, 500),
    ).toBeLessThanOrEqual(280);
    expect(fitted.plotHeight).toBeLessThan(PLOT_HEIGHT);
    // Never smaller than a readable plot: a tiny frame scrolls instead.
    const tiny = chartLayout({
      containerWidth: 500,
      categories: ["a"],
      seriesCount: 1,
      type: "bar",
      tickLabels: ticks,
      fitHeight: 40,
    });
    expect(tiny.plotHeight).toBe(MIN_PLOT_HEIGHT);
  });

  it("estimates a wrapping legend's height, and none for one series", () => {
    expect(legendHeight(["Only"], 300)).toBe(0);
    expect(legendHeight(["Met", "Missed"], 300)).toBe(8 + 16);
    // Each item is 16 + 7 per character: two 23-character items cannot share 300 px.
    expect(
      legendHeight(["Paused for the customer", "Paused for the customer"], 300),
    ).toBe(8 + 16 * 2 + 4);
  });

  it("widens the value axis for long tick labels", () => {
    const layout = chartLayout({
      containerWidth: 600,
      categories: ["a"],
      seriesCount: 1,
      type: "bar",
      tickLabels: ["0 h", "1250.5 h"],
    });
    expect(layout.padLeft).toBe(textWidth("1250.5 h") + 10);
  });

  it("draws at real size and shows a scroll hint and a named frame only when it scrolls", () => {
    // A year of weeks: more bars than the 640 px fallback holds.
    const year = [...weeks, ...weeks];
    const wide: ReportChartData = {
      type: "bar",
      unit: "count",
      categories: year,
      series: [{ key: "x", label: "X", values: year.map(() => 1) }],
    };
    // Without ResizeObserver (jsdom) the chart is drawn at the fallback width.
    const { container, unmount } = render(
      <ReportChart chart={wide} label="Wide" />,
    );
    const svg = container.querySelector('svg[role="img"]');
    expect(Number(svg?.getAttribute("width"))).toBeGreaterThanOrEqual(
      FALLBACK_WIDTH,
    );
    expect(screen.getByTestId("chart-scroll-hint")).toBeTruthy();
    expect(
      screen.getByRole("region", { name: "reports:chartScroll.region" }),
    ).toBeTruthy();
    expect(container.innerHTML).not.toContain("…");
    unmount();
    render(<ReportChart chart={bar} label="Narrow" />);
    expect(screen.queryByTestId("chart-scroll-hint")).toBeNull();
    expect(screen.queryByRole("region")).toBeNull();
  });
});

const bar: ReportChartData = {
  type: "bar",
  unit: "count",
  categories: ["Mon", "Tue", "Wed"],
  series: [
    { key: "met", label: "Met", values: [3, 5, null] },
    { key: "missed", label: "Missed", values: [1, 0, 2] },
  ],
};

describe("ReportChart", () => {
  it("is one named image, with a mark and a hover title for every value", () => {
    const { container } = render(
      <ReportChart chart={bar} label="SLA: chart" />,
    );
    expect(screen.getByRole("img", { name: "SLA: chart" })).toBeTruthy();
    // 3 + 3 categories x series, minus the null
    expect(container.querySelectorAll("rect")).toHaveLength(5);
    expect(container.querySelector("title")?.textContent).toBe("Met, Mon: 3");
    expect(screen.getByText("Missed")).toBeTruthy();
  });

  it("labels every bar with its value and uses whole-number count ticks", () => {
    const { container } = render(<ReportChart chart={bar} label="SLA" />);
    const labels = [...container.querySelectorAll('[data-testid="bar-value"]')];
    expect(labels.map((node) => node.textContent)).toEqual([
      "3",
      "5",
      "1",
      "0",
      "2",
    ]);
    expect(labels.every((node) => node.getAttribute("aria-hidden"))).toBe(true);
    const axis = [...container.querySelectorAll("line + text")].map(
      (node) => node.textContent,
    );
    expect(axis).toEqual(["0", "2", "4", "6"]);
  });

  it("skips a label that would not fit over its bar", () => {
    const { container } = render(
      <ReportChart
        label="Wide"
        chart={{
          type: "bar",
          unit: "count",
          categories: Array.from({ length: 30 }, (_, i) => `c${i}`),
          series: [
            {
              key: "a",
              label: "A",
              values: Array.from({ length: 30 }, () => 1234),
            },
          ],
        }}
      />,
    );
    expect(
      container.querySelectorAll('[data-testid="bar-value"]'),
    ).toHaveLength(0);
  });

  it("keeps a chart of all-null counts drawable", () => {
    const { container } = render(
      <ReportChart
        label="Empty"
        chart={{
          type: "bar",
          unit: "count",
          categories: ["a"],
          series: [{ key: "a", label: "A", values: [null] }],
        }}
      />,
    );
    expect(
      container.querySelectorAll('[data-testid="bar-value"]'),
    ).toHaveLength(0);
  });

  it("draws a line with a gap as two lines", () => {
    const { container } = render(
      <ReportChart
        label="Trend"
        chart={{
          type: "line",
          unit: "percent",
          categories: ["a", "b", "c", "d"],
          series: [{ key: "x", label: "X", values: [10, null, 30, 40] }],
        }}
      />,
    );
    expect(container.querySelectorAll("polyline")).toHaveLength(2);
    expect(container.querySelectorAll("circle")).toHaveLength(3);
  });

  it("uses design tokens only, never a literal colour", () => {
    const { container } = render(<ReportChart chart={bar} label="x" />);
    expect(container.innerHTML).not.toMatch(/#[0-9a-fA-F]{3,8}|rgb\(|hsl\(/);
    expect(container.querySelector("rect")?.getAttribute("class")).toContain(
      "fill-chart-1",
    );
  });
});

describe("ReportChart variants", () => {
  const two: ReportChartData = {
    type: "bar",
    unit: "count",
    categories: ["urgent", "high"],
    series: [
      { key: "met", label: "Met", values: [3, 5] },
      { key: "missed", label: "Missed", values: [1, 3] },
    ],
  };
  const long: ReportChartData = {
    ...two,
    display: "horizontal",
    categories: [
      "Infrastructure managed services platform for the northern region",
      "Help Desk",
    ],
  };
  const marks = (container: HTMLElement) =>
    [...container.querySelectorAll("rect")].map((rect) => ({
      x: Number(rect.getAttribute("x")),
      y: Number(rect.getAttribute("y")),
      width: Number(rect.getAttribute("width")),
      height: Number(rect.getAttribute("height")),
    }));

  it("sets grouped bars side by side", () => {
    const { container } = render(
      <ReportChart chart={{ ...two, display: "grouped" }} label="Grouped" />,
    );
    const [metUrgent, , missedUrgent] = marks(container);
    expect(marks(container)).toHaveLength(4);
    expect(missedUrgent?.x).toBeGreaterThan(metUrgent?.x ?? Number.NaN);
    expect(screen.queryByTestId("bar-total")).toBeNull();
  });

  it("stacks bars on one another and states each total", () => {
    const { container } = render(
      <ReportChart chart={{ ...two, display: "stacked" }} label="Stacked" />,
    );
    const [metUrgent, , missedUrgent] = marks(container);
    expect(marks(container)).toHaveLength(4);
    expect(missedUrgent?.x).toBe(metUrgent?.x);
    expect((missedUrgent?.y ?? 0) + (missedUrgent?.height ?? 0)).toBeCloseTo(
      metUrgent?.y ?? Number.NaN,
    );
    expect(
      screen.getAllByTestId("bar-total").map((node) => node.textContent),
    ).toEqual(["4", "8"]);
    expect(screen.queryByTestId("bar-value")).toBeNull();
  });

  it("runs horizontal bars down the side with whole wrapped labels", () => {
    const { container } = render(<ReportChart chart={long} label="Side" />);
    const [metFirst, metSecond] = marks(container);
    expect(metFirst?.x).toBe(metSecond?.x);
    expect(metSecond?.y).toBeGreaterThan(metFirst?.y ?? Number.NaN);
    expect(metSecond?.width).toBeGreaterThan(metFirst?.width ?? Number.NaN);
    const lines = [...container.querySelectorAll("tspan")].map(
      (node) => node.textContent,
    );
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.join(" ")).toBe(long.categories.join(" "));
    expect(container.textContent).not.toContain("\u2026");
    expect(marks(container)).toHaveLength(4);
  });

  it("falls back to upright bars when a fixed frame is too short for the rows", () => {
    const many: ReportChartData = {
      ...two,
      display: "horizontal",
      categories: Array.from({ length: 12 }, (_, index) => `person ${index}`),
      series: [
        {
          key: "open",
          label: "Open",
          values: Array.from({ length: 12 }, () => 2),
        },
      ],
    };
    const tall = render(<ReportChart chart={many} label="Tall" />);
    const [first, second] = marks(tall.container);
    expect(second?.x).toBe(first?.x);
    tall.unmount();
    const short = render(
      <ReportChart chart={many} label="Short" fitHeight={150} />,
    );
    const [left, right] = marks(short.container);
    expect(right?.x).toBeGreaterThan(left?.x ?? Number.NaN);
    expect(right?.y).toBe(left?.y);
  });

  it.each(["grouped", "horizontal"])(
    "draws a labelled target line and keeps it inside the axis (%s)",
    (display) => {
      const { container } = render(
        <ReportChart
          chart={{ ...two, display, targetLine: { value: 40, label: "Goal" } }}
          label="Target"
        />,
      );
      const target = screen.getByTestId("chart-target-line");
      expect(target.textContent).toBe("Goal");
      expect(
        target.querySelector("line")?.getAttribute("stroke-dasharray"),
      ).toBe("4 3");
      expect(container.textContent).toContain("40");
      expect(marks(container)).toHaveLength(4);
    },
  );

  it("states a stacked segment's share of its own category, and hides it again", () => {
    const { container } = render(
      <ReportChart chart={{ ...two, display: "stacked" }} label="Hover" />,
    );
    const readout = screen.getByTestId("chart-hover-readout");
    const rects = container.querySelectorAll("rect");
    expect(readout.className).toContain("hidden");
    fireEvent.mouseEnter(rects[0] as SVGRectElement);
    // 3 of the "urgent" stack's 4, never of the series' 8.
    expect(readout.textContent).toBe(
      "urgent · Met: 3 · reports:chart.share 75",
    );
    fireEvent.mouseLeave(rects[0] as SVGRectElement);
    expect(readout.textContent).toBe("");
    // 3 of the "high" stack's 8.
    fireEvent.mouseEnter(rects[3] as SVGRectElement);
    expect(readout.textContent).toBe(
      "high · Missed: 3 · reports:chart.share 38",
    );
  });

  it.each(["grouped", "horizontal"])(
    "claims no share on a %s bar",
    (display) => {
      const { container } = render(
        <ReportChart chart={{ ...two, display }} label="Hover" />,
      );
      fireEvent.mouseEnter(container.querySelector("rect") as SVGRectElement);
      expect(screen.getByTestId("chart-hover-readout").textContent).toBe(
        "urgent · Met: 3",
      );
    },
  );

  it("claims no share on a line, where days are not parts of a whole", () => {
    const { container } = render(
      <ReportChart
        label="Burndown"
        chart={{
          type: "line",
          unit: "count",
          categories: ["d1", "d2", "d3", "d4", "d5"],
          series: [
            { key: "scope", label: "Scope", values: [10, 10, 10, 10, 10] },
          ],
        }}
      />,
    );
    fireEvent.mouseEnter(container.querySelector("circle") as SVGCircleElement);
    expect(screen.getByTestId("chart-hover-readout").textContent).toBe(
      "d1 · Scope: 10",
    );
  });

  it("drills only the marks that have a handle, and shows a pointer only there", () => {
    const onMarkDrill = vi.fn();
    const getMarkHandle = vi.fn((category: number, series: string) =>
      category === 1 && series === "missed" ? "handle-1" : null,
    );
    const { container, rerender } = render(
      <ReportChart
        chart={two}
        label="Click"
        getMarkHandle={getMarkHandle}
        onMarkDrill={onMarkDrill}
      />,
    );
    const rects = [...container.querySelectorAll("rect")];
    for (const rect of rects) fireEvent.click(rect);
    expect(onMarkDrill.mock.calls).toEqual([["handle-1"]]);
    expect(
      rects.map((rect) =>
        rect.getAttribute("class")?.includes("cursor-pointer"),
      ),
    ).toEqual([false, false, false, true]);
    rerender(
      <ReportChart chart={two} label="Click" getMarkHandle={getMarkHandle} />,
    );
    expect(container.innerHTML).not.toContain("cursor-pointer");
  });

  it.each(["grouped", "stacked", "horizontal"])(
    "uses only token colours and one rect per value (%s)",
    (display) => {
      const { container } = render(
        <ReportChart
          chart={{ ...two, display, targetLine: { value: 4, label: "Goal" } }}
          label="Tokens"
        />,
      );
      expect(container.innerHTML).not.toMatch(
        /#[0-9a-fA-F]{3,8}|rgb\(|hsl\(|oklch\(/,
      );
      expect(container.querySelectorAll("rect")).toHaveLength(4);
    },
  );
});

describe("horizontal label column (wide Latin and CJK)", () => {
  const wide = "W".repeat(80);
  const cjk = "基础架构托管服务平台支持";
  const layoutOf = (containerWidth: number, categories: string[]) =>
    horizontalChartLayout({
      containerWidth,
      categories,
      seriesCount: 1,
      valueLabels: ["0", "10"],
    });

  it("estimates capitals, wide scripts and emoji wider than the axis average", () => {
    expect(horizontalTextWidth("aaaa")).toBe(26);
    expect(horizontalTextWidth("AB")).toBe(15);
    expect(horizontalTextWidth("MW@%#")).toBe(50);
    expect(horizontalTextWidth(cjk)).toBe(132);
    expect(horizontalTextWidth("🚀")).toBe(11);
  });

  it.each([200, 390, 640, 1200])(
    "breaks an 80-character word inside its column at %i px, cutting nothing",
    (containerWidth) => {
      const layout = layoutOf(containerWidth, [wide, "Help Desk"]);
      const [first] = layout.lines;
      expect(first?.join("")).toBe(wide);
      for (const line of layout.lines.flat()) {
        expect(horizontalTextWidth(line)).toBeLessThanOrEqual(220);
        expect(
          layout.padLeft - 8 - horizontalTextWidth(line),
        ).toBeGreaterThanOrEqual(0);
      }
      // Each row holds all its wrapped lines, so no row overlaps the next.
      expect(layout.rowHeight).toBeGreaterThanOrEqual(
        (first?.length ?? 0) * 12,
      );
      expect(layout.width).toBeGreaterThanOrEqual(
        layout.padLeft + layout.plotWidth,
      );
      expect(layout.scrolls).toBe(layout.width > containerWidth);
    },
  );

  it("never splits a conjunct across wrapped lines", () => {
    const label = `${"W".repeat(21)}क्षEnterprise`;
    const [lines] = layoutOf(640, [label]).lines;
    expect(lines?.join("")).toBe(label);
    expect(lines?.length).toBeGreaterThan(1);
    expect(lines?.some((line) => line.includes("क्ष"))).toBe(true);
  });

  it.each(["ကျောင်းသား", "က္ခ"])(
    "keeps the marks of %s on their base wherever the line breaks",
    (word) => {
      for (let lead = 10; lead <= 22; lead += 1) {
        const label = `${"W".repeat(lead)}${word.repeat(6)}`;
        const [lines] = layoutOf(640, [label]).lines;
        expect(lines?.join("")).toBe(label);
        expect(lines?.filter((line) => /^\p{M}/u.test(line))).toEqual([]);
      }
    },
  );

  it("widens the drawing past a narrow frame instead of clipping the label", () => {
    const layout = layoutOf(200, [wide]);
    expect(layout.scrolls).toBe(true);
    expect(layout.width).toBeGreaterThan(200);
  });

  it.each([
    ["W", wide],
    ["CJK", cjk],
  ])("draws every %s line inside the drawing, unshortened", (_name, label) => {
    const { container } = render(
      <ReportChart
        label="Side"
        chart={{
          type: "bar",
          unit: "count",
          display: "horizontal",
          categories: [label],
          series: [{ key: "open", label: "Open", values: [3] }],
        }}
      />,
    );
    const lines = [...container.querySelectorAll("tspan")];
    expect(lines.map((line) => line.textContent).join("")).toBe(label);
    for (const line of lines)
      expect(
        Number(line.getAttribute("x")) -
          horizontalTextWidth(line.textContent ?? ""),
      ).toBeGreaterThanOrEqual(0);
    expect(container.textContent).not.toContain("\u2026");
  });
});
