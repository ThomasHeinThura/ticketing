import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectNoA11yViolations } from "../test/a11y";
import { mountCompiledMotionStyles } from "../test/compile-motion-css";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./table";

afterEach(() => {
  cleanup();
});

describe("Table", () => {
  it("renders header and body rows as real table semantics", () => {
    render(
      <Table scrollLabel="Rows">
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>Alpha</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(
      screen.getByRole("columnheader", { name: "Name" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Alpha" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Rows" })).toContainElement(
      screen.getByRole("table"),
    );
  });

  it("names an opted-in scroll region without changing table semantics or its label", async () => {
    const { baseElement } = render(
      <Table scrollLabel="Delivery history" aria-label="Delivery rows">
        <TableHeader>
          <TableRow>
            <TableHead>Result</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>Delivered</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    const region = screen.getByRole("region", { name: "Delivery history" });
    expect(region).toContainElement(
      screen.getByRole("table", { name: "Delivery rows" }),
    );
    expect(screen.getByRole("cell", { name: "Delivered" })).toBeInTheDocument();
    await expectNoA11yViolations(baseElement);
  });

  it("fades the cut edge of a scrolling table by default and can turn the fade off", () => {
    const { rerender } = render(
      <Table scrollLabel="Wide rows">
        <TableBody>
          <TableRow>
            <TableCell>Alpha</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    const viewport = () =>
      screen
        .getByRole("region", { name: "Wide rows" })
        .querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport()?.className).toContain("mask-r-from-");
    rerender(
      <Table scrollLabel="Wide rows" scrollFade={false}>
        <TableBody>
          <TableRow>
            <TableCell>Alpha</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    expect(viewport()?.className).not.toContain("mask-r-from-");
  });

  it("leaves vertical overscroll chaining on for an inline scrolling table", () => {
    render(
      <Table scrollLabel="Wide rows">
        <TableBody>
          <TableRow>
            <TableCell>Alpha</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );

    const viewport = screen
      .getByRole("region", { name: "Wide rows" })
      .querySelector('[data-slot="scroll-area-viewport"]');
    expect(viewport).toHaveClass("data-has-overflow-x:overscroll-x-contain");
    expect(viewport).not.toHaveClass("overscroll-contain");
    expect(viewport).not.toHaveClass("overscroll-y-contain");
  });

  it("adds shared pointer and keyboard press feedback only to interactive rows and suppresses scale when disabled or dragging", async () => {
    const styles = await mountCompiledMotionStyles([
      "press-feedback",
      "[--press-scale:0.99]",
      "transition-[color,background-color,border-color,scale]",
    ]);

    try {
      const onRowClick = vi.fn();
      const { rerender } = render(
        <Table scrollLabel="Rows">
          <TableHeader>
            <TableRow data-testid="header-row">
              <TableHead>Name</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow data-testid="static-row">
              <TableCell>Static</TableCell>
            </TableRow>
            <TableRow
              interactive
              tabIndex={0}
              data-testid="clickable-row"
              onClick={onRowClick}
            >
              <TableCell>Clickable</TableCell>
            </TableRow>
          </TableBody>
        </Table>,
      );

      const headerRow = screen.getByTestId("header-row");
      const staticRow = screen.getByTestId("static-row");
      const clickableRow = screen.getByTestId("clickable-row");

      for (const row of [headerRow, staticRow]) {
        expect(row).toHaveClass("transition-colors");
        expect(row).not.toHaveClass("press-feedback", "cursor-pointer");
        expect(row).not.toHaveAttribute("data-interactive");
        fireEvent.keyDown(row, { key: "Enter" });
        fireEvent.keyDown(row, { key: " " });
        expect(row).not.toHaveAttribute("data-pressed");
      }

      expect(clickableRow).toHaveAttribute("data-interactive", "");
      expect(clickableRow).toHaveClass(
        "press-feedback",
        "[--press-scale:0.99]",
        "cursor-pointer",
      );
      expect(clickableRow).not.toHaveClass("transition-colors");

      fireEvent.click(clickableRow);
      expect(onRowClick).toHaveBeenCalledTimes(1);

      expect(getComputedStyle(clickableRow).scale).toBe("none");
      expect(
        getComputedStyle(clickableRow).getPropertyValue("--tw-duration").trim(),
      ).toBe(".12s");
      expect(
        getComputedStyle(clickableRow).getPropertyValue("--press-scale").trim(),
      ).toMatch(/^0?\.99$/);

      fireEvent.keyDown(clickableRow, { key: "Enter" });
      expect(clickableRow).toHaveAttribute("data-pressed", "");
      expect(getComputedStyle(clickableRow).scale).toMatch(/^0?\.99$/);
      expect(
        getComputedStyle(clickableRow).getPropertyValue("--tw-duration").trim(),
      ).toMatch(/^0m?s$/);

      fireEvent.keyUp(clickableRow, { key: "Enter" });
      expect(clickableRow).not.toHaveAttribute("data-pressed");
      expect(getComputedStyle(clickableRow).scale).toBe("none");
      expect(
        getComputedStyle(clickableRow).getPropertyValue("--tw-duration").trim(),
      ).toMatch(/^0m?s$/);

      fireEvent.keyDown(clickableRow, { key: " " });
      expect(clickableRow).toHaveAttribute("data-pressed", "");
      fireEvent.blur(clickableRow);
      expect(clickableRow).not.toHaveAttribute("data-pressed");

      rerender(
        <Table scrollLabel="Rows">
          <TableBody>
            <TableRow
              interactive
              data-dragging=""
              data-pressed=""
              data-testid="clickable-row"
              onClick={onRowClick}
            >
              <TableCell>Clickable</TableCell>
            </TableRow>
          </TableBody>
        </Table>,
      );
      expect(getComputedStyle(screen.getByTestId("clickable-row")).scale).toBe(
        "none",
      );

      rerender(
        <Table scrollLabel="Rows">
          <TableBody>
            <TableRow
              interactive
              aria-disabled="true"
              tabIndex={0}
              data-testid="clickable-row"
              onClick={onRowClick}
            >
              <TableCell>Clickable</TableCell>
            </TableRow>
          </TableBody>
        </Table>,
      );
      const disabledRow = screen.getByTestId("clickable-row");
      fireEvent.keyDown(disabledRow, { key: "Enter" });
      fireEvent.keyDown(disabledRow, { key: " " });
      expect(disabledRow).not.toHaveAttribute("data-pressed");
      expect(getComputedStyle(disabledRow).scale).toBe("none");
    } finally {
      styles.cleanup();
    }
  });
});
