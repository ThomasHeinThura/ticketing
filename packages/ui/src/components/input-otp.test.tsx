import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { expectNoA11yViolations } from "../test/a11y";
import { SegmentedOtpInput } from "./input-otp";
import { Label } from "./label";

describe("SegmentedOtpInput", () => {
  const originalElementFromPoint = Object.getOwnPropertyDescriptor(
    document,
    "elementFromPoint",
  );

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    document.elementFromPoint = vi.fn(() => null);
  });

  afterEach(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    if (originalElementFromPoint) {
      Object.defineProperty(
        document,
        "elementFromPoint",
        originalElementFromPoint,
      );
    } else {
      delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    }
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it("preserves external Label naming, handles formatted paste, and passes axe", async () => {
    const onComplete = vi.fn();
    function Harness() {
      const [code, setCode] = useState("");
      return (
        <div>
          <Label htmlFor="email-otp-test">Email code</Label>
          <SegmentedOtpInput
            id="email-otp-test"
            onChange={setCode}
            onComplete={onComplete}
            value={code}
          />
        </div>
      );
    }

    const { container } = render(<Harness />);
    const input = screen.getByLabelText("Email code") as HTMLInputElement;
    fireEvent.paste(input, {
      clipboardData: { getData: () => "204 - 861" },
    });
    expect(input.value).toBe("204861");
    expect(onComplete).toHaveBeenCalledWith("204861");
    await expectNoA11yViolations(container);
  });
});
