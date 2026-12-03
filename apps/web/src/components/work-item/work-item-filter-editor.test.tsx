import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseWorkItemFilterText } from "@/lib/work-item-filter";
import { translate } from "@/test/en-translation";
import WorkItemFilterEditor from "./work-item-filter-editor";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      translate(key, options),
  }),
}));

function pickOption(option: HTMLElement) {
  fireEvent.pointerDown(option);
  fireEvent.pointerUp(option);
  fireEvent.click(option);
}

function StatefulEditor({
  filter,
  onApply,
}: {
  filter: string;
  onApply: (filter: string) => void;
}) {
  const [mode, setMode] = useState<"visual" | "text">("visual");
  return (
    <WorkItemFilterEditor
      filter={filter}
      mode={mode}
      onApply={onApply}
      onModeChange={setMode}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("work-item filter editor", () => {
  it("VW-32 keeps requester @me through visual editing, text and apply", async () => {
    const onApply = vi.fn();
    render(<StatefulEditor filter="requester:@me" onApply={onApply} />);
    expect(await screen.findByLabelText("Value for Requester")).toHaveValue(
      "@me",
    );
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    expect(
      screen.getByLabelText(translate("workItems:filter.textLabel")),
    ).toHaveValue("requester:@me");
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    expect(onApply).toHaveBeenCalledWith("requester:@me");
  });
  it("SV-11: switches nested @me and relative-date filters losslessly between visual and text modes", async () => {
    const onApply = vi.fn();
    render(
      <StatefulEditor filter="assignee:@me AND due:>=7d" onApply={onApply} />,
    );

    expect(await screen.findByLabelText("Value for Assignee")).toHaveValue(
      "@me",
    );
    expect(screen.getByLabelText("Value for Due date")).toHaveValue("7d");
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    expect(
      screen.getByLabelText(translate("workItems:filter.textLabel")),
    ).toHaveValue("AND(assignee:@me,due:>=7d)");
    expect(
      parseWorkItemFilterText(
        screen
          .getByLabelText(translate("workItems:filter.textLabel"))
          .getAttribute("value") ?? "",
      ),
    ).toEqual(parseWorkItemFilterText("assignee:@me AND due:>=7d"));
  });

  it("VW-33 / SV-11: adds a nested OR group and submits the matching AST", async () => {
    const onApply = vi.fn();
    render(
      <WorkItemFilterEditor
        filter=""
        mode="visual"
        onApply={onApply}
        onModeChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Add condition/ }));
    const groupsBefore = screen.getAllByTestId("filter-group");
    const rootGroup = groupsBefore.at(0);
    expect(rootGroup).toBeDefined();
    if (!rootGroup) throw new Error("Expected the root filter group.");
    fireEvent.click(
      within(rootGroup).getByRole("button", { name: /Add group/ }),
    );
    const groups = screen.getAllByTestId("filter-group");
    expect(groups).toHaveLength(2);
    const nestedGroup = groups.at(1);
    expect(nestedGroup).toBeDefined();
    if (!nestedGroup) throw new Error("Expected the nested filter group.");

    fireEvent.click(
      within(nestedGroup).getByRole("button", { name: /Add condition/ }),
    );
    const currentNestedGroup = screen.getAllByTestId("filter-group").at(1);
    expect(currentNestedGroup).toBeDefined();
    if (!currentNestedGroup)
      throw new Error("Expected the current nested filter group.");
    fireEvent.click(
      within(currentNestedGroup).getByRole("button", {
        name: /^Group operator(:|$)/,
      }),
    );
    pickOption(await screen.findByRole("button", { name: "any (OR)" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));

    const applied = parseWorkItemFilterText(
      onApply.mock.calls[0]?.[0] as string,
    );
    expect(applied).toEqual({
      op: "and",
      clauses: [
        { field: "state.group", op: "eq", value: "started" },
        {
          op: "or",
          clauses: [
            { field: "state.group", op: "eq", value: "started" },
            { field: "state.group", op: "eq", value: "started" },
          ],
        },
      ],
    });
  });

  it("limits enum in-values to the field's supported choices", async () => {
    const onApply = vi.fn();
    render(
      <WorkItemFilterEditor
        filter="state:started"
        mode="visual"
        onApply={onApply}
        onModeChange={vi.fn()}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /^Operator for State group(:|$)/ }),
    );
    pickOption(await screen.findByRole("button", { name: "is one of" }));
    expect(screen.getByRole("checkbox", { name: "started" })).toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: "completed" }),
    ).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "completed" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));

    expect(
      parseWorkItemFilterText(onApply.mock.calls[0]?.[0] as string),
    ).toEqual({
      field: "state.group",
      op: "in",
      value: ["started", "completed"],
    });
  });

  it("switches a single-leaf filter without inventing a group", () => {
    const onApply = vi.fn();
    render(<StatefulEditor filter="assignee:@me" onApply={onApply} />);

    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    expect(
      screen.getByLabelText(translate("workItems:filter.textLabel")),
    ).toHaveValue("assignee:@me");
    fireEvent.click(screen.getByRole("button", { name: "Visual" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    expect(onApply).toHaveBeenCalledWith("assignee:@me");
  });

  it("keeps explicit archived/deleted lifecycle selection in filter text", async () => {
    const onApply = vi.fn();
    render(<StatefulEditor filter="lifecycle:deleted" onApply={onApply} />);

    expect(
      await screen.findByRole("button", { name: /^Value for Lifecycle(:|$)/ }),
    ).toHaveTextContent("deleted");
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    const textFilter = screen.getByLabelText(
      translate("workItems:filter.textLabel"),
    );
    expect(textFilter).toHaveValue("lifecycle:deleted");
    expect(
      parseWorkItemFilterText(textFilter.getAttribute("value") ?? ""),
    ).toEqual({ field: "lifecycle", op: "eq", value: "deleted" });
  });

  it("keeps invalid text in text mode and explains why it cannot switch or apply", () => {
    const onApply = vi.fn();
    const onModeChange = vi.fn();
    render(
      <WorkItemFilterEditor
        filter=""
        mode="text"
        onApply={onApply}
        onModeChange={onModeChange}
      />,
    );

    fireEvent.change(
      screen.getByLabelText(translate("workItems:filter.textLabel")),
      {
        target: { value: "assignee:@me AND" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Visual" }));
    expect(onModeChange).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Expected a filter term",
    );

    fireEvent.click(screen.getByRole("button", { name: "Apply filter" }));
    expect(onApply).not.toHaveBeenCalled();
  });

  it.each([
    ["403", "Access denied"],
    ["422", "Filter field unavailable: label"],
  ])(
    "shows the API's %s filter error without hiding the query",
    (status, message) => {
      render(
        <WorkItemFilterEditor
          filter="label:urgent"
          mode="text"
          apiError={`${status}: ${message}`}
          onApply={vi.fn()}
          onModeChange={vi.fn()}
        />,
      );
      expect(screen.getByTestId("work-item-search-error")).toHaveTextContent(
        `${status}: ${message}`,
      );
      expect(
        screen.getByLabelText(translate("workItems:filter.textLabel")),
      ).toHaveValue("label:urgent");
    },
  );

  it("keeps an unavailable recognized field visible and removable in visual mode", async () => {
    const onApply = vi.fn();
    render(
      <WorkItemFilterEditor
        filter="label:urgent"
        mode="visual"
        onApply={onApply}
        onModeChange={vi.fn()}
      />,
    );
    const unavailable = await screen.findByTestId("filter-unavailable-field");
    expect(unavailable).toHaveTextContent("not available yet");
    fireEvent.click(
      within(unavailable).getByRole("button", { name: "Remove label filter" }),
    );
    expect(screen.getByText("No filters are active.")).toBeInTheDocument();
  });

  it("shows translated labels, not raw ids, in the closed field, operator and group selectors", async () => {
    render(
      <WorkItemFilterEditor
        filter="AND(priority:>=high,due:<7d)"
        mode="visual"
        onApply={vi.fn()}
        onModeChange={vi.fn()}
      />,
    );
    const fields = await screen.findAllByRole("button", {
      name: /^Filter field(:|$)/,
    });
    expect(fields.map((field) => field.textContent)).toEqual([
      "Priority",
      "Due date",
    ]);
    expect(
      screen.getByRole("button", { name: /^Operator for Priority(:|$)/ }),
    ).toHaveTextContent("at or after / at least");
    expect(
      screen.getByRole("button", { name: /^Group operator(:|$)/ }),
    ).toHaveTextContent("all (AND)");
  });

  it("focuses its first control on mount only when asked", () => {
    const { unmount } = render(
      <WorkItemFilterEditor
        filter=""
        mode="visual"
        onApply={vi.fn()}
        onModeChange={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Visual" })).not.toHaveFocus();
    unmount();
    render(
      <WorkItemFilterEditor
        filter=""
        mode="visual"
        autoFocus
        onApply={vi.fn()}
        onModeChange={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Visual" })).toHaveFocus();
  });

  it("closes on Escape from a field, but not from inside an open picker popover", async () => {
    const onClose = vi.fn();
    render(
      <WorkItemFilterEditor
        filter="priority:high"
        mode="visual"
        onClose={onClose}
        onApply={vi.fn()}
        onModeChange={vi.fn()}
      />,
    );
    const field = (
      await screen.findAllByRole("button", { name: /^Filter field(:|$)/ })
    )[0];
    if (!field) throw new Error("expected a field selector");
    fireEvent.click(field);
    const option = await screen.findByRole("option", { name: "Assignee" });
    fireEvent.keyDown(option, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("button", { name: "Apply filter" }), {
      key: "Escape",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close from Escape inside an open operator picker popover", async () => {
    const onClose = vi.fn();
    render(
      <WorkItemFilterEditor
        filter="priority:high"
        mode="visual"
        onClose={onClose}
        onApply={vi.fn()}
        onModeChange={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: /^Operator for Priority(:|$)/,
      }),
    );
    const option = await screen.findByRole("button", { name: "is one of" });
    fireEvent.keyDown(option, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });
});
