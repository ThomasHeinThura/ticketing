import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyToClipboard } from "../lib/copy-to-clipboard";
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
    cleanup();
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

  it("copies outside secure contexts and restores focus without leaving the value in the DOM", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    const old = Object.getOwnPropertyDescriptor(document, "execCommand");
    const copy = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: copy,
    });
    try {
      render(<CopyButton label="Copy ID" value="example-id" />);
      const button = screen.getByRole("button", { name: "Copy ID" });
      button.focus();
      await act(async () => {
        fireEvent.click(button);
      });
      expect(copy).toHaveBeenCalledWith("copy");
      expect(button).toHaveFocus();
      expect(button).toHaveAttribute("data-copied", "true");
      expect(document.querySelector("textarea")).toBeNull();
    } finally {
      if (old) Object.defineProperty(document, "execCommand", old);
      else Reflect.deleteProperty(document, "execCommand");
    }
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

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(screen.queryByText("Clipboard unavailable")).toBeNull();

    await act(async () => {
      fireEvent.click(button);
    });
    expect(onError).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Clipboard unavailable")).toBeInTheDocument();
  });

  it("suppresses stale fallback when a newer copy or value change supersedes the first write", async () => {
    let rejectFirst!: (reason?: unknown) => void;
    const firstWrite = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    writeText.mockImplementation((text: string) =>
      text === "value-a" ? firstWrite : Promise.resolve(),
    );
    const oldExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    const execCopy = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCopy,
    });

    try {
      const onCopied = vi.fn();
      const onError = vi.fn();
      const { rerender } = render(
        <CopyButton
          copiedLabel="Copied"
          label="Copy"
          onCopied={onCopied}
          onError={onError}
          value="value-a"
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Copy" }));

      rerender(
        <CopyButton
          copiedLabel="Copied"
          label="Copy"
          onCopied={onCopied}
          onError={onError}
          value="value-b"
        />,
      );

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      });
      expect(onCopied).toHaveBeenCalledTimes(1);
      expect(onCopied).toHaveBeenCalledWith("value-b");
      expect(screen.getByRole("button")).toHaveAttribute("data-copied", "true");

      await act(async () => {
        rejectFirst(new Error("denied"));
        await Promise.resolve();
      });

      expect(execCopy).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onCopied).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button")).toHaveAttribute("data-copied", "true");
    } finally {
      if (oldExecCommand)
        Object.defineProperty(document, "execCommand", oldExecCommand);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("suppresses stale fallback across two separate CopyButton instances", async () => {
    let rejectFirst!: (reason?: unknown) => void;
    const firstWrite = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    writeText.mockImplementation((text: string) =>
      text === "row-a" ? firstWrite : Promise.resolve(),
    );
    const oldExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    const execCopy = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCopy,
    });

    try {
      const onCopiedA = vi.fn();
      const onErrorA = vi.fn();
      const onCopiedB = vi.fn();
      const onErrorB = vi.fn();
      render(
        <>
          <CopyButton
            copiedLabel="Copied"
            label="Copy A"
            onCopied={onCopiedA}
            onError={onErrorA}
            value="row-a"
          />
          <CopyButton
            copiedLabel="Copied"
            label="Copy B"
            onCopied={onCopiedB}
            onError={onErrorB}
            value="row-b"
          />
        </>,
      );

      const buttonA = screen.getByRole("button", { name: "Copy A" });
      const buttonB = screen.getByRole("button", { name: "Copy B" });

      writeText.mockResolvedValueOnce(undefined);
      await act(async () => {
        fireEvent.click(buttonA);
      });
      expect(buttonA).toHaveAttribute("data-copied", "true");
      onCopiedA.mockClear();

      fireEvent.click(buttonA);
      await act(async () => {
        fireEvent.click(buttonB);
      });

      expect(onCopiedB).toHaveBeenCalledWith("row-b");
      expect(buttonB).toHaveAttribute("data-copied", "true");

      await act(async () => {
        rejectFirst(new Error("denied"));
        await Promise.resolve();
      });

      expect(execCopy).not.toHaveBeenCalled();
      expect(onCopiedA).not.toHaveBeenCalled();
      expect(onErrorA).not.toHaveBeenCalled();
      expect(onErrorB).not.toHaveBeenCalled();
      expect(buttonA.getAttribute("data-copied")).toBeNull();
      expect(buttonB).toHaveAttribute("data-copied", "true");
    } finally {
      if (oldExecCommand)
        Object.defineProperty(document, "execCommand", oldExecCommand);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });

  it("suppresses stale CopyButton feedback on both native rejection and resolution after a newer standalone copy", async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: () => void;
    const firstWrite = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    const secondWrite = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });
    let calls = 0;
    writeText.mockImplementation(() => {
      calls += 1;
      if (calls === 1) return firstWrite;
      if (calls === 3) return secondWrite;
      return Promise.resolve();
    });

    const onCopied = vi.fn();
    const onError = vi.fn();
    render(
      <CopyButton
        copiedLabel="Copied"
        copyFailedLabel="Copy failed"
        label="Copy"
        onCopied={onCopied}
        onError={onError}
        value="button-val"
      />,
    );

    const button = screen.getByRole("button", { name: "Copy" });

    // 1) Button copy fails after a newer standalone copy succeeds -> no error feedback.
    fireEvent.click(button);
    await expect(copyToClipboard("standalone-1")).resolves.toBe(true);
    await act(async () => {
      rejectFirst(new Error("denied"));
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByText("Copy failed")).toBeNull();

    // 2) Button copy succeeds after a newer standalone copy succeeds -> no copied feedback.
    fireEvent.click(button);
    await expect(copyToClipboard("standalone-2")).resolves.toBe(true);
    await act(async () => {
      resolveSecond();
      await Promise.resolve();
    });
    expect(onCopied).not.toHaveBeenCalled();
    expect(button.getAttribute("data-copied")).toBeNull();
  });
});
