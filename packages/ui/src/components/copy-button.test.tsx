import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyButton } from "./copy-button";

describe("CopyButton", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    vi.useFakeTimers();
    writeText.mockClear().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("copies value, shows checkmark state for 1500ms, then resets", async () => {
    const onCopied = vi.fn();
    render(
      <CopyButton
        copiedLabel="Copied link"
        label="Copy link"
        onCopied={onCopied}
        value="https://example.com/invite/123"
      />,
    );

    const button = screen.getByRole("button", { name: "Copy link" });
    await act(async () => {
      fireEvent.click(button);
    });

    expect(writeText).toHaveBeenCalledWith("https://example.com/invite/123");
    expect(onCopied).toHaveBeenCalledWith("https://example.com/invite/123");
    expect(button.getAttribute("data-copied")).toBe("true");
    expect(screen.getAllByText("Copied link").length).toBeGreaterThan(0);

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(button.getAttribute("data-copied")).toBeNull();
  });

  it("calls onError and never fakes copied when clipboard write fails or is unavailable", async () => {
    const onCopied = vi.fn();
    const onError = vi.fn();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });

    render(
      <CopyButton
        copyFailedLabel="Clipboard unavailable"
        label="Copy token"
        onCopied={onCopied}
        onError={onError}
        value="secret-token"
      />,
    );

    const button = screen.getByRole("button", { name: "Copy token" });
    await act(async () => {
      fireEvent.click(button);
    });

    expect(onCopied).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("data-copied")).toBeNull();
    expect(screen.getByText("Clipboard unavailable")).toBeInTheDocument();
  });
});
