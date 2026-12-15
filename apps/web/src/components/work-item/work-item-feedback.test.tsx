import { act, render, screen } from "@testing-library/react";
import { memo } from "react";
import { describe, expect, it } from "vitest";
import {
  useWorkItemFeedback,
  WorkItemFeedbackProvider,
} from "./work-item-feedback";

let announce: (message: string) => void = () => {};
let renders = 0;
const Capture = memo(function Capture() {
  renders += 1;
  announce = useWorkItemFeedback().announce;
  return null;
});

describe("WorkItemFeedbackProvider", () => {
  it("changes the live region for a repeated message without re-rendering consumers", () => {
    renders = 0;
    render(
      <WorkItemFeedbackProvider>
        <Capture />
      </WorkItemFeedbackProvider>,
    );
    expect(renders).toBe(1);
    const region = screen.getByTestId("work-item-status");
    expect(region).toHaveAttribute("role", "status");
    act(() => announce("Changes saved."));
    const first = region.textContent;
    act(() => announce("Changes saved."));
    const second = region.textContent;
    act(() => announce("Changes saved."));
    expect(first).toContain("Changes saved.");
    expect(second).toContain("Changes saved.");
    expect(second).not.toBe(first);
    expect(region.textContent).not.toBe(second);
    expect(renders).toBe(1);
  });
});
