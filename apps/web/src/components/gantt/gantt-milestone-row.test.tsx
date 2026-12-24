import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GanttMilestoneRow } from "./gantt-milestone-row";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const base = {
  rangeStart: new Date("2026-01-01T00:00:00Z"),
  rangeEnd: new Date("2026-01-31T00:00:00Z"),
  columns: "repeat(31, 1rem)",
  width: "31rem",
  taskWidth: "20",
  labelDays: 4,
};

describe("Gantt milestone row", () => {
  it("renders visible milestones along the top row", () => {
    render(
      <GanttMilestoneRow
        {...base}
        milestones={[
          {
            id: "m1",
            name: "Beta",
            date: "2026-01-08T00:00:00Z",
            reachedAt: null,
            customerVisible: true,
            projectId: "project-1",
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ]}
      />,
    );
    expect(screen.getByTestId("gantt-milestone-row")).toBeInTheDocument();
    expect(screen.getByText("◆ Beta")).toHaveAttribute(
      "style",
      expect.stringContaining("grid-column: 8 / span 4"),
    );
  });

  it("hides the row when the project has no in-range milestones", () => {
    const { container } = render(
      <GanttMilestoneRow {...base} milestones={[]} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
