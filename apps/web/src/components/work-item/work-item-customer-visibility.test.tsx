import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import WorkItemCustomerVisibility from "./work-item-customer-visibility";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: vi.fn() },
}));

afterEach(cleanup);

function renderControl(
  props: Partial<Parameters<typeof WorkItemCustomerVisibility>[0]> = {},
) {
  const onChange = vi.fn();
  render(
    <WorkItemCustomerVisibility
      workItem={{ customerVisibility: "private" }}
      canEdit
      portalEnabled
      onChange={onChange}
      {...props}
    />,
  );
  return onChange;
}

function openPopover() {
  fireEvent.click(screen.getByTestId("work-item-customer-visibility-control"));
}

describe("WorkItemCustomerVisibility (CP-16)", () => {
  it('shows "Visible to customer organisation" off by default and shares on toggle', () => {
    const onChange = renderControl();
    openPopover();
    const toggle = screen.getByRole("switch", {
      name: "workItems:customerVisibility.label",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith("organisation");
  });

  it("unshares from the on state", () => {
    const onChange = renderControl({
      workItem: { customerVisibility: "organisation" },
    });
    openPopover();
    const toggle = screen.getByRole("switch");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith("private");
  });

  it("preview lists title, status, priority, dates, description, public comments only", () => {
    renderControl();
    openPopover();
    const items = screen
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(items).toEqual([
      "workItems:customerVisibility.preview.title",
      "workItems:customerVisibility.preview.status",
      "workItems:customerVisibility.preview.priority",
      "workItems:customerVisibility.preview.dates",
      "workItems:customerVisibility.preview.description",
      "workItems:customerVisibility.preview.publicComments",
    ]);
    expect(
      screen.getByText("workItems:customerVisibility.neverShared"),
    ).toBeInTheDocument();
  });

  it("is disabled and explains why when the project portal flag is off", () => {
    const onChange = renderControl({ portalEnabled: false });
    openPopover();
    const toggle = screen.getByRole("switch");
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByText("workItems:customerVisibility.portalOff"),
    ).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("still lets staff unshare an item while the portal is off", () => {
    renderControl({
      portalEnabled: false,
      workItem: { customerVisibility: "organisation" },
    });
    openPopover();
    expect(screen.getByRole("switch")).not.toHaveAttribute("aria-disabled");
    expect(
      screen.queryByText("workItems:customerVisibility.portalOff"),
    ).toBeNull();
  });

  it("is hidden without work_item:update", () => {
    const { container } = render(
      <WorkItemCustomerVisibility
        workItem={{ customerVisibility: "organisation" }}
        canEdit={false}
        portalEnabled
        onChange={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
