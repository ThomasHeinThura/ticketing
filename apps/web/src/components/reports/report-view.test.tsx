import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReportEnvelope } from "@/fetchers/report";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options && "n" in options)
        return `${key} ${options.n}/${options.needed}`;
      if (options && "count" in options) return `${key} ${options.count}`;
      if (key === "reports:context.window")
        return `${key} ${options?.from} to ${options?.to}`;
      return options &&
        typeof options.defaultValue === "string" &&
        options.defaultValue
        ? options.defaultValue
        : key;
    },
  }),
}));
vi.mock("@/lib/format", () => ({
  formatDate: (value: string) => String(value).slice(0, 10),
  formatDateTime: (value: string) => String(value).slice(0, 16),
}));

import { ReportDrillDialog } from "./report-drill";
import { ReportTable } from "./report-table";
import {
  markDrillHandle,
  ReportContextLine,
  ReportEmpty,
  ReportMetrics,
  ReportNotes,
  ReportVisual,
} from "./report-view";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => (
    <a href="/">{children}</a>
  ),
}));
const items = vi.hoisted(() => ({
  data: { data: [] as unknown[] },
  isLoading: false,
  isError: false,
}));
vi.mock("@/hooks/queries/report", () => ({
  useReportItems: () => items,
  useWidgetItems: () => items,
  useCustomItems: () => items,
}));

afterEach(cleanup);

function report(overrides: Partial<ReportEnvelope> = {}): ReportEnvelope {
  return {
    key: "sla_attainment",
    title: "SLA attainment",
    category: "promises",
    tier: 1,
    scope: { kind: "reach", projectCount: 3 },
    window: {
      preset: "30",
      from: "2026-09-25T00:00:00.000Z",
      to: "2026-10-24T09:30:00.000Z",
      days: 30,
      live: false,
    },
    asOf: "2026-10-24T09:30:00.000Z",
    boundary: "live",
    snapshot: null,
    sources: {
      metricSnapshot: false,
      cycleSnapshot: false,
      liveComponents: ["selected_period"],
    },
    filters: {},
    options: {},
    choices: [],
    metrics: [
      {
        key: "attainment",
        label: "Attainment",
        unit: "percent",
        value: null,
        n: 3,
        needed: 10,
      },
      { key: "met", label: "Met", unit: "count", value: 3, n: 3, needed: 0 },
    ],
    chart: {
      type: "bar",
      unit: "count",
      categories: ["urgent", "high"],
      series: [{ key: "met", label: "Met", values: [2, 1] }],
    },
    columns: [
      { key: "priority", label: "Priority", kind: "text" },
      { key: "met", label: "Met", kind: "number" },
      { key: "attainment", label: "Attainment", kind: "percent" },
    ],
    rows: [
      {
        priority: "urgent",
        met: 2,
        attainment: { n: 3, needed: 10 },
        _drill: "urgent",
      },
      { priority: "high", met: 1, attainment: null },
    ],
    truncated: false,
    empty: null,
    excluded: null,
    notes: [],
    drill: true,
    costVisible: false,
    ...overrides,
  };
}

describe("the honesty rule on screen", () => {
  it("shows 'not enough data (3 of 10)', never 0% or 100% or a blank (RP-1)", () => {
    render(<ReportMetrics metrics={report().metrics} empty={false} />);
    expect(screen.getByText("reports:notEnoughData 3/10")).toBeTruthy();
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.queryByText("100%")).toBeNull();
  });

  it("sets 'not enough data' as body copy, not at the size of a figure", () => {
    render(<ReportMetrics metrics={report().metrics} empty={false} />);
    const sentence = screen.getByText("reports:notEnoughData 3/10");
    expect(sentence.className).not.toMatch(/text-(2|3)xl/);
    expect(sentence.className).toContain("text-sm");
  });

  it("shows an exact quarter-hour as 0.25 hours", () => {
    const data = report({
      metrics: [
        {
          key: "hours",
          label: "Hours logged",
          unit: "hours",
          value: 0.25,
          n: 1,
          needed: 0,
        },
      ],
    });
    render(<ReportMetrics metrics={data.metrics} empty={false} />);
    expect(screen.getByText("0.25 h")).toBeTruthy();
  });

  it("states scope, window, as-of time and that it is computed live (RP-3, RP-4, RP-9)", () => {
    render(<ReportContextLine report={report()} />);
    const line = screen.getByTestId("report-context").textContent ?? "";
    expect(line).toContain("reports:context.scopeReach 3");
    expect(line).toContain("reports:context.window");
    expect(line).toContain("reports:context.asOf");
    expect(line).toContain("reports:context.live");
    expect(screen.getByTestId("report-sources").textContent).toContain(
      "reports:context.sourcesLive",
    );
  });

  it("shows a custom window's inclusive final date while retaining UTC date semantics", () => {
    const { rerender } = render(
      <ReportContextLine
        report={report({
          window: {
            preset: "custom",
            from: "2026-10-24T00:00:00.000Z",
            to: "2026-10-25T00:00:00.000Z",
            days: 1,
            live: false,
          },
        })}
      />,
    );
    expect(screen.getByTestId("report-context").textContent).toContain(
      "reports:context.window",
    );
    expect(screen.getByTestId("report-context").textContent).toContain(
      "reports:context.window 2026-10-24 to 2026-10-24",
    );
    const partialDay = report({
      window: {
        preset: "custom",
        from: "2026-10-24T00:00:00.000Z",
        to: "2026-10-25T12:00:00.000Z",
        days: 2,
        live: false,
      },
    });
    rerender(<ReportContextLine report={partialDay} />);
    expect(screen.getByTestId("report-context").textContent).toContain(
      "reports:context.window 2026-10-24 to 2026-10-25",
    );
  });

  it("states the boundary between stored closed days and the live current period (RP-9)", () => {
    const snapshot = {
      closedDays: 28,
      uncoveredDays: 0,
      computedAt: "2026-10-24T09:00:00.000Z",
      through: "2026-10-24T00:00:00.000Z",
    };
    const sources = {
      metricSnapshot: true,
      cycleSnapshot: false,
      liveComponents: ["current_period"],
    };
    const { rerender } = render(
      <ReportContextLine
        report={report({ boundary: "mixed", snapshot, sources })}
      />,
    );
    const text = () => screen.getByTestId("report-boundary").textContent ?? "";
    expect(text()).toBe("reports:context.mixed 28");
    rerender(
      <ReportContextLine
        report={report({
          boundary: "snapshot",
          snapshot,
          sources: { ...sources, liveComponents: [] },
        })}
      />,
    );
    expect(text()).toBe("reports:context.snapshot 28");
    rerender(<ReportContextLine report={report()} />);
    expect(text()).toBe("reports:context.live");
  });

  it("states the cycle snapshot source without inventing a daily snapshot count", () => {
    render(
      <ReportContextLine
        report={report({
          boundary: "snapshot",
          snapshot: null,
          sources: {
            metricSnapshot: false,
            cycleSnapshot: true,
            liveComponents: [],
          },
        })}
      />,
    );
    expect(screen.getByTestId("report-boundary").textContent).toBe(
      "reports:context.cycleSnapshot",
    );
    expect(screen.getByTestId("report-sources").textContent).toContain(
      "reports:context.sourcesHistorical",
    );
  });

  it("does not infer provenance for older saved reports without source metadata", () => {
    const { sources: _sources, ...legacy } = report();
    render(<ReportContextLine report={legacy} />);
    expect(screen.getByTestId("report-sources").textContent).toBe(
      "reports:context.sourcesUnknown",
    );
  });

  it("says a live report is live instead of naming a window", () => {
    render(
      <ReportContextLine
        report={report({ window: { ...report().window, live: true } })}
      />,
    );
    expect(screen.getByTestId("report-context").textContent).toContain(
      "reports:context.windowLive",
    );
  });

  it("says when a trend cannot be drawn (RP-6)", () => {
    render(
      <ReportMetrics
        empty={false}
        metrics={[
          {
            key: "attainment",
            label: "Attainment",
            unit: "percent",
            value: 80,
            n: 12,
            needed: 10,
            trend: { status: "insufficient", reason: "needs_two_periods" },
          },
          {
            key: "met",
            label: "Met",
            unit: "count",
            value: 3,
            n: 3,
            needed: 0,
            trend: { status: "ok", direction: "up", delta: 2, previous: 1 },
          },
        ]}
      />,
    );
    expect(screen.getByText("reports:trend.insufficient")).toBeTruthy();
    expect(screen.getByText("reports:trend.up")).toBeTruthy();
  });

  it("shows an empty report as a dash with an explanation, and no chart (RP-5)", () => {
    const empty = report({
      empty: { reason: "no_data_in_window", outsideWindow: 7, excluded: null },
      chart: null,
      rows: [],
    });
    const { container } = render(
      <>
        <ReportEmpty report={empty} />
        <ReportVisual report={empty} view={undefined} />
      </>,
    );
    expect(screen.getByText("—")).toBeTruthy();
    expect(screen.getByText("reports:empty.noDataInWindow 7")).toBeTruthy();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("table")).toBeNull();
  });

  it("renders the notes it was given", () => {
    render(<ReportNotes notes={["sla_policy_changed"]} />);
    expect(screen.getByRole("alert").textContent).toBe("sla_policy_changed");
  });
});

describe("a chart always has its table (RP-11)", () => {
  it("offers the chart and the table as tabs, and shows the same numbers in the table", () => {
    const onViewChange = vi.fn();
    const { rerender, container } = render(
      <ReportVisual
        report={report()}
        view={undefined}
        onViewChange={onViewChange}
      />,
    );
    expect(screen.getByRole("img")).toBeTruthy();
    const tab = screen.getByRole("tab", { name: "reports:views.table" });
    fireEvent.click(tab);
    expect(onViewChange).toHaveBeenCalledWith("table");
    rerender(
      <ReportVisual
        report={report()}
        view="table"
        onViewChange={onViewChange}
      />,
    );
    expect(container.querySelector('svg[role="img"]')).toBeNull();
    const table = screen.getByRole("table", { name: "reports:tableLabel" });
    expect(table.textContent).toContain("urgent");
    expect(table.textContent).toContain("reports:notEnoughData 3/10");
  });

  it("is only a table when the report has no chart", () => {
    render(<ReportVisual report={report({ chart: null })} view={undefined} />);
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
  });
});

describe("a wide table shows it scrolls (3 Nov)", () => {
  it("fades the cut edge of its named frame and carries a hint shown only while it overflows", () => {
    render(
      <ReportTable
        columns={report().columns}
        rows={report().rows}
        label="Ageing: table"
      />,
    );
    const region = screen.getByRole("region", { name: "Ageing: table" });
    const viewport = region.querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport?.className).toContain("mask-r-from-");
    const hint = screen.getByTestId("table-scroll-hint");
    // The hint counts the data columns, sits outside the scrolling frame, and is shown by CSS
    // only when the frame reports horizontal overflow.
    expect(hint.textContent).toBe(
      `reports:chartScroll.hint ${report().columns.length}`,
    );
    expect(region.contains(hint)).toBe(false);
    expect(hint.className).toContain("hidden");
    expect(hint.className).toContain(
      "group-has-[[data-slot=scroll-area-viewport][data-has-overflow-x]]/report-table:flex",
    );
  });
});

describe("drill-down (RP-12)", () => {
  it("opens the rows that have a handle, and only those", () => {
    const onDrill = vi.fn();
    render(
      <ReportTable
        columns={report().columns}
        rows={report().rows}
        label="t"
        onDrill={onDrill}
      />,
    );
    const open = screen.getAllByRole("button", { name: "reports:drill.open" });
    expect(open).toHaveLength(1);
    fireEvent.click(open[0] as HTMLElement);
    expect(onDrill).toHaveBeenCalledWith("urgent");
  });

  it("lists the items behind a number", () => {
    items.data = {
      data: [
        {
          kind: "work_item",
          key: "RPT-1",
          title: "First",
          projectKey: "P",
          state: "Open",
          priority: "high",
        },
      ],
    };
    render(
      <ReportDrillDialog
        workspaceId="w1"
        reportKey="throughput"
        search={{}}
        handle="2026-10-19"
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("RPT-1")).toBeTruthy();
    expect(screen.getByText("First")).toBeTruthy();
  });

  it("lists time entries by hours, with no rate or cost column", () => {
    items.data = {
      data: [
        {
          kind: "time_entry",
          key: "te1",
          title: "Fixed the thing",
          projectKey: "P",
          state: null,
          priority: null,
          date: "2026-10-23",
          person: "Ada",
          hours: 0.25,
          workItemKey: "RPT-9",
        },
      ],
    };
    render(
      <ReportDrillDialog
        workspaceId="w1"
        reportKey="utilisation"
        search={{}}
        handle="Ada"
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("Ada")).toBeTruthy();
    expect(screen.getByText("0.25 h")).toBeTruthy();
    expect(screen.getByText("RPT-9")).toBeTruthy();
    const headings = screen
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent);
    expect(headings).toContain("reports:drill.hours");
    expect(headings.join(" ")).not.toMatch(/rate|cost/i);
  });

  it("lists cost entries with their description and currency, without rates or amounts", () => {
    items.data = {
      data: [
        {
          kind: "cost_entry",
          key: "ce1",
          title: "Licence — Annual seats",
          projectKey: "P",
          state: null,
          priority: null,
          date: "2026-10-12",
          person: "Ada",
          workItemKey: "RPT-9",
          currency: "EUR",
        },
      ],
    };
    render(
      <ReportDrillDialog
        workspaceId="w1"
        reportKey="cost_to_deliver"
        search={{}}
        handle="budget:b1"
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("Licence — Annual seats")).toBeTruthy();
    expect(screen.getByText("EUR")).toBeTruthy();
    expect(screen.getByText("RPT-9")).toBeTruthy();
    const headings = screen
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent);
    expect(headings).toContain("reports:columns.currency");
    expect(headings.join(" ")).not.toMatch(/rate|amount/i);
  });

  it("lists articles for the knowledge base report", () => {
    items.data = {
      data: [
        {
          kind: "article",
          key: "art1",
          title: "Reset your password",
          projectKey: null,
          state: "published",
          priority: null,
        },
      ],
    };
    render(
      <ReportDrillDialog
        workspaceId="w1"
        reportKey="kb_deflection"
        search={{}}
        handle="Reset your password"
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("Reset your password")).toBeTruthy();
    expect(screen.getByText("published")).toBeTruthy();
  });

  it("says when nothing matches", () => {
    items.data = { data: [] };
    render(
      <ReportDrillDialog
        workspaceId="w1"
        reportKey="throughput"
        search={{}}
        handle="x"
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("reports:drill.empty")).toBeTruthy();
  });
});

describe("drill from headline figures and chart marks", () => {
  const count = (key: string, value: number) => ({
    key,
    label: key,
    unit: "count" as const,
    value,
    n: value,
    needed: 0,
  });

  it("opens the live SLA figures that have items", () => {
    const onDrill = vi.fn();
    render(
      <ReportMetrics
        empty={false}
        reportKey="sla_attainment"
        onDrill={onDrill}
        metrics={[
          count("met", 4),
          count("on_track", 3),
          count("at_risk", 2),
          count("breached", 0),
          count("unassigned_sla", 1),
        ]}
      />,
    );
    // Not "met" (no live list) and not the zero.
    const buttons = screen.getAllByRole("button", {
      name: "reports:detail.drillMetric",
    });
    expect(buttons).toHaveLength(3);
    for (const button of buttons) fireEvent.click(button);
    expect(onDrill.mock.calls).toEqual([
      ["live:on_track"],
      ["live:at_risk"],
      ["live:unassigned_sla"],
    ]);
  });

  it("opens the raised figure of throughput, and nothing without a drill", () => {
    const onDrill = vi.fn();
    const metrics = [count("completed", 5), count("raised", 7)];
    const { rerender } = render(
      <ReportMetrics
        empty={false}
        reportKey="throughput"
        onDrill={onDrill}
        metrics={metrics}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "reports:detail.drillMetric" }),
    );
    expect(onDrill).toHaveBeenCalledWith("raised");
    rerender(
      <ReportMetrics empty={false} reportKey="throughput" metrics={metrics} />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the breakdown table under the chart, and the table alone on the table view", () => {
    const onViewChange = vi.fn();
    const { rerender, container } = render(
      <ReportVisual
        report={report()}
        view="chart"
        onViewChange={onViewChange}
      />,
    );
    expect(container.querySelector('svg[role="img"]')).not.toBeNull();
    expect(
      screen.getByRole("heading", { name: "reports:detail.breakdown" }),
    ).toBeTruthy();
    expect(screen.getByRole("table")).toBeTruthy();
    rerender(
      <ReportVisual
        report={report()}
        view="table"
        onViewChange={onViewChange}
      />,
    );
    expect(container.querySelector('svg[role="img"]')).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "reports:detail.breakdown" }),
    ).toBeNull();
    expect(screen.getByRole("table")).toBeTruthy();
  });

  it("maps a throughput mark to its series and week", () => {
    const onDrill = vi.fn();
    const { container } = render(
      <ReportVisual
        view="chart"
        onDrill={onDrill}
        report={report({
          key: "throughput",
          chart: {
            type: "bar",
            unit: "count",
            categories: ["2026-10-12", "2026-10-19"],
            series: [
              { key: "completed", label: "Completed", values: [2, 3] },
              { key: "raised", label: "Raised", values: [4, 5] },
            ],
          },
          columns: [{ key: "week", label: "Week", kind: "date" }],
          rows: [
            { week: "2026-10-12", _drill: "2026-10-12" },
            { week: "2026-10-19", _drill: "2026-10-19" },
          ],
        })}
      />,
    );
    const rects = container.querySelectorAll('svg[role="img"] rect');
    fireEvent.click(rects[1] as SVGRectElement);
    fireEvent.click(rects[2] as SVGRectElement);
    expect(onDrill.mock.calls).toEqual([
      ["completed:2026-10-19"],
      ["raised:2026-10-12"],
    ]);
  });
});

describe("chart marks drill only what they draw", () => {
  const chart = (
    categories: string[],
    keys: string[],
    type: "bar" | "line" = "bar",
  ): ReportEnvelope["chart"] => ({
    type,
    unit: "count",
    categories,
    series: keys.map((key) => ({
      key,
      label: key,
      values: categories.map(() => 2),
    })),
  });
  const rows = (first: string, names: string[]) =>
    names.map((name) => ({ [first]: name, _drill: `id-${name}` }));
  const columns = (key: string) => [{ key, label: key, kind: "text" as const }];

  it.each([
    ["sla_attainment", "priority", ["urgent"], ["urgent"], ["met", "missed"]],
    ["breach_analysis", "reason", ["Waiting"], ["Waiting"], ["breaches"]],
    ["customer_performance", "customer", ["Acme"], ["Acme"], ["raised"]],
    ["sla_trend", "week", ["2026-10-12"], ["2026-10-12"], ["attainment"]],
    ["custom", "group", ["High"], ["High"], ["value"]],
    ["work_mix", "type", ["Bug"], ["Bug"], ["high", "low"]],
    ["flow", "state", ["Open"], ["Open"], ["w1", "m1", "over"]],
    [
      "customer_volume_trend",
      "customer",
      ["Northwind"],
      ["2026-10-12"],
      ["org-1", "org-2"],
    ],
    // One customer named like a week: its row matches the category, and still must not drill.
    [
      "customer_volume_trend",
      "week",
      ["2026-10-12"],
      ["2026-10-12"],
      ["org-1"],
    ],
    ["portfolio_health", "project", ["Help desk"], ["red"], ["projects"]],
  ])(
    "leaves %s marks without a pointer or a drill",
    (key, first, names, categories, keys) => {
      const onDrill = vi.fn();
      const { container } = render(
        <ReportVisual
          view="chart"
          onDrill={onDrill}
          report={report({
            key,
            chart: chart(
              categories,
              keys,
              key === "customer_volume_trend" ? "line" : "bar",
            ),
            columns: columns(first),
            rows: rows(first, names),
          })}
        />,
      );
      const marks = container.querySelectorAll(
        'svg[role="img"] rect, svg[role="img"] circle',
      );
      expect(marks.length).toBeGreaterThan(0);
      for (const mark of marks) {
        fireEvent.click(mark);
        expect(mark.getAttribute("class")).not.toContain("cursor-pointer");
      }
      expect(onDrill).not.toHaveBeenCalled();
    },
  );

  it("drills the workload open bar by assignee, never the overdue bar", () => {
    const onDrill = vi.fn();
    const { container } = render(
      <ReportVisual
        view="chart"
        onDrill={onDrill}
        report={report({
          key: "workload",
          chart: chart(["Ada"], ["open", "overdue"]),
          columns: columns("assignee"),
          rows: rows("assignee", ["Ada"]),
        })}
      />,
    );
    const marks = container.querySelectorAll('svg[role="img"] rect');
    expect(marks).toHaveLength(2);
    expect(marks[0]?.getAttribute("class")).toContain("cursor-pointer");
    expect(marks[1]?.getAttribute("class")).not.toContain("cursor-pointer");
    for (const mark of marks) fireEvent.click(mark);
    expect(onDrill.mock.calls).toEqual([["id-Ada"]]);
  });

  it.each([
    ["cycle_time", "bucket", "items"],
    ["stale_work", "assignee", "stale"],
  ])("drills %s marks with their own row's handle", (key, first, series) => {
    const onDrill = vi.fn();
    const { container } = render(
      <ReportVisual
        view="chart"
        onDrill={onDrill}
        report={report({
          key,
          chart: chart(["a", "b"], [series]),
          columns: columns(first),
          rows: rows(first, ["a", "b"]),
        })}
      />,
    );
    const marks = container.querySelectorAll('svg[role="img"] rect');
    expect(marks[1]?.getAttribute("class")).toContain("cursor-pointer");
    fireEvent.click(marks[1] as SVGRectElement);
    expect(onDrill.mock.calls).toEqual([["id-b"]]);
  });

  it("drills a single-series mark with its own row's handle, and refuses a mismatch", () => {
    const onDrill = vi.fn();
    const ageing = report({
      key: "ageing",
      chart: chart(["< 1 day", "1-3 days"], ["open"]),
      columns: columns("bucket"),
      rows: rows("bucket", ["< 1 day", "1-3 days"]),
    });
    const { container } = render(
      <ReportVisual view="chart" onDrill={onDrill} report={ageing} />,
    );
    const marks = container.querySelectorAll('svg[role="img"] rect');
    expect(marks[1]?.getAttribute("class")).toContain("cursor-pointer");
    fireEvent.click(marks[1] as SVGRectElement);
    expect(onDrill.mock.calls).toEqual([["id-1-3 days"]]);
    const reversed = { ...ageing, rows: [...ageing.rows].reverse() };
    expect(markDrillHandle(reversed, 0, "open")).toBeNull();
    expect(markDrillHandle({ ...ageing, drill: false }, 0, "open")).toBeNull();
    expect(markDrillHandle({ ...ageing, chart: null }, 0, "open")).toBeNull();
  });

  it("opens each throughput week's completed and raised items from named buttons", () => {
    const onDrill = vi.fn();
    render(
      <ReportVisual
        view="table"
        onDrill={onDrill}
        report={report({
          key: "throughput",
          columns: [{ key: "week", label: "Week", kind: "date" }],
          rows: [
            { week: "2026-10-12", _drill: "2026-10-12" },
            { week: "2026-10-19", _drill: "2026-10-19" },
          ],
        })}
      />,
    );
    const completed = screen.getAllByRole("button", {
      name: "reports:drill.openCompletedFor",
    });
    const raised = screen.getAllByRole("button", {
      name: "reports:drill.openRaisedFor",
    });
    expect(completed.map((button) => button.textContent)).toEqual([
      "reports:drill.openCompleted",
      "reports:drill.openCompleted",
    ]);
    expect(raised).toHaveLength(2);
    expect(
      screen.queryByRole("button", { name: "reports:drill.open" }),
    ).toBeNull();
    for (const button of [...completed, ...raised]) {
      expect(button.tagName).toBe("BUTTON");
      expect(button).not.toHaveAttribute("tabindex", "-1");
      fireEvent.click(button);
    }
    expect(onDrill.mock.calls).toEqual([
      ["completed:2026-10-12"],
      ["completed:2026-10-19"],
      ["raised:2026-10-12"],
      ["raised:2026-10-19"],
    ]);
  });
});
