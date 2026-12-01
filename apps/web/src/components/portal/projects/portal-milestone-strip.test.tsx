import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PortalProjectDetail } from "@/fetchers/portal/projects";
import { PortalMilestoneStrip } from "./portal-milestone-strip";
import { PortalMilestonesTab } from "./portal-milestones-tab";

vi.mock("@/lib/i18n/portal-translation", () => ({
  usePortalTranslation: () => ({ t: (key: string) => key, i18n: {} }),
}));

const milestones: PortalProjectDetail["milestones"] = [
  {
    id: "m2",
    name: "Launch",
    date: "2026-06-30T00:00:00.000Z",
    reachedAt: null,
  },
  {
    id: "m1",
    name: "Kick-off",
    date: "2026-01-10T00:00:00.000Z",
    reachedAt: "2026-01-10T00:00:00.000Z",
  },
];

describe("PortalMilestoneStrip", () => {
  it("draws only the milestones it is given, in date order, with each one's state", () => {
    render(<PortalMilestoneStrip milestones={milestones} />);
    const items = within(
      screen.getByRole("list", { name: "projects.detail.milestones.timeline" }),
    ).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("Kick-off"),
      expect.stringContaining("Launch"),
    ]);
    expect(items[0]).toHaveTextContent("projects.detail.milestones.reached");
    expect(items[1]).toHaveTextContent("projects.detail.milestones.planned");
  });

  it("renders nothing without milestones", () => {
    const { container } = render(<PortalMilestoneStrip milestones={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("does not mutate the milestones it receives", () => {
    const before = milestones.map((milestone) => milestone.id);
    render(<PortalMilestoneStrip milestones={milestones} />);
    expect(milestones.map((milestone) => milestone.id)).toEqual(before);
  });
});

describe("PortalMilestonesTab", () => {
  it("shows the strip above the dated list", () => {
    render(
      <PortalMilestonesTab
        project={{ milestones } as unknown as PortalProjectDetail}
      />,
    );
    expect(
      screen.getByRole("list", { name: "projects.detail.milestones.timeline" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "projects.detail.milestones.title" }),
    ).toBeInTheDocument();
    // The strip and the list each carry the names.
    expect(screen.getAllByText("Launch")).toHaveLength(2);
  });
});
