import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && "count" in options ? `${key} ${options.count}` : key,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...props }: { to: string; children?: ReactNode }) => (
    <a {...props} href={to}>
      {children}
    </a>
  ),
}));

import { ReportDiagnostics } from "./report-diagnostics";

afterEach(cleanup);

const SLA = "/dashboard/settings/workspace/sla-policies";
const PROJECTS = "/agent/projects";

const hrefs = (container: HTMLElement) =>
  [...container.querySelectorAll("a")].map((a) => a.getAttribute("href"));

describe("ReportDiagnostics", () => {
  it("renders nothing without diagnostics", () => {
    for (const diagnostics of [undefined, []]) {
      const { container, unmount } = render(
        <ReportDiagnostics diagnostics={diagnostics} />,
      );
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it("words all five codes with their count, variant and allowlisted link", () => {
    const { container } = render(
      <ReportDiagnostics
        canManageSlaPolicies
        diagnostics={[
          { code: "sla_policies_unpublished", count: 1, actionPath: SLA },
          { code: "sla_no_policy_assigned", count: 2, actionPath: SLA },
          { code: "sla_open_items_unpinned", count: 3, actionPath: SLA },
          { code: "projects_without_health", count: 4, actionPath: PROJECTS },
          {
            code: "projects_without_organisation",
            count: 5,
            actionPath: PROJECTS,
          },
        ]}
      />,
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(5);
    expect(
      screen.getByText("reports:diagnostics.sla_policies_unpublished 1"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("reports:diagnostics.projects_without_organisation 5"),
    ).toBeInTheDocument();
    for (const alert of alerts.slice(0, 3))
      expect(alert.className).toContain("border-warning");
    for (const alert of alerts.slice(3))
      expect(alert.className).toContain("border-info");
    expect(hrefs(container)).toEqual([SLA, SLA, SLA, "/agent", "/agent"]);
    expect(
      screen.getAllByText("reports:diagnostics.actions.manageSlaPolicies"),
    ).toHaveLength(3);
    expect(
      screen.getAllByText("reports:diagnostics.actions.viewProjects"),
    ).toHaveLength(2);
  });

  it.each([undefined, false])(
    "keeps the SLA warning but offers no management without sla_policy:manage (%s)",
    (canManageSlaPolicies) => {
      const diagnostics = [
        { code: "sla_no_policy_assigned", count: 2, actionPath: SLA },
        { code: "projects_without_health", count: 1, actionPath: PROJECTS },
      ];
      const { container, rerender } = render(
        <ReportDiagnostics
          diagnostics={diagnostics}
          {...(canManageSlaPolicies === undefined
            ? {}
            : { canManageSlaPolicies })}
        />,
      );
      expect(
        screen.getByText("reports:diagnostics.sla_no_policy_assigned 2"),
      ).toBeInTheDocument();
      expect(hrefs(container)).toEqual(["/agent"]);
      rerender(
        <ReportDiagnostics diagnostics={diagnostics} canManageSlaPolicies />,
      );
      expect(hrefs(container)).toEqual([SLA, "/agent"]);
    },
  );

  it("never links anywhere the server names outside the allowlist", () => {
    const { container } = render(
      <ReportDiagnostics
        diagnostics={[
          {
            code: "sla_no_policy_assigned",
            count: 1,
            actionPath: "https://example.test/",
          },
          {
            code: "projects_without_health",
            count: 1,
            actionPath: "/agent/projects/../god-mode",
          },
          { code: "sla_open_items_unpinned", count: 1 },
        ]}
      />,
    );
    expect(screen.getAllByRole("alert")).toHaveLength(3);
    expect(hrefs(container)).toEqual([]);
  });

  it("leaves out a code it has no words for", () => {
    const { container } = render(
      <ReportDiagnostics
        diagnostics={[{ code: "toString", count: 1, actionPath: SLA }]}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
