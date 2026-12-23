import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ScrollOwnerProvider, useHasScrollOwner } from "./scroll-owner-context";

afterEach(() => {
  cleanup();
});

function Probe() {
  return <output data-testid="value">{String(useHasScrollOwner())}</output>;
}

describe("ScrollOwnerProvider", () => {
  it("is false without a provider and true inside one", () => {
    const { rerender } = render(<Probe />);
    expect(screen.getByTestId("value")).toHaveTextContent("false");

    rerender(
      <ScrollOwnerProvider>
        <Probe />
      </ScrollOwnerProvider>,
    );
    expect(screen.getByTestId("value")).toHaveTextContent("true");
  });
});
