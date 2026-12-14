import { afterEach, describe, expect, it, vi } from "vitest";
import { copyToClipboard, copyToClipboardStatus } from "./copy-to-clipboard";

const originalClipboard = navigator.clipboard;
const originalExecCommand = document.execCommand;

afterEach(() => {
  Object.defineProperty(navigator, "clipboard", {
    value: originalClipboard,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(document, "execCommand", {
    value: originalExecCommand,
    configurable: true,
    writable: true,
  });
  vi.restoreAllMocks();
});

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, "clipboard", {
    value,
    configurable: true,
    writable: true,
  });
}

describe("copyToClipboard", () => {
  it("uses the async clipboard API when it is available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });

    await expect(copyToClipboard("hello")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("hello");
  });

  it("falls back to execCommand when the clipboard API is missing", async () => {
    // Plain-HTTP self-hosted instances land here: not a secure context.
    setClipboard(undefined);
    const textareaState: {
      value?: string;
      selectionStart?: number;
      selectionEnd?: number;
    } = {};
    const execCommand = vi.fn(function (this: Document, _cmd: string) {
      // Capture textarea state at the moment execCommand is called (before removal)
      const textarea = document.querySelector("textarea");
      if (textarea) {
        textareaState.value = textarea.value;
        textareaState.selectionStart = textarea.selectionStart;
        textareaState.selectionEnd = textarea.selectionEnd;
      }
      return true;
    });
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
      writable: true,
    });

    await expect(copyToClipboard("hello")).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith("copy");
    // Verify the textarea had the correct text and was selected at copy time
    expect(textareaState.value).toBe("hello");
    expect(textareaState.selectionStart).toBe(0);
    expect(textareaState.selectionEnd).toBe("hello".length);
  });

  it("falls back to execCommand when the clipboard API rejects", async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error("denied")) });
    const textareaState: {
      value?: string;
      selectionStart?: number;
      selectionEnd?: number;
    } = {};
    const execCommand = vi.fn(function (this: Document, _cmd: string) {
      // Capture textarea state at the moment execCommand is called
      const textarea = document.querySelector("textarea");
      if (textarea) {
        textareaState.value = textarea.value;
        textareaState.selectionStart = textarea.selectionStart;
        textareaState.selectionEnd = textarea.selectionEnd;
      }
      return true;
    });
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
      writable: true,
    });

    await expect(copyToClipboard("hello")).resolves.toBe(true);
    // Verify the textarea had the correct text and was selected at copy time
    expect(textareaState.value).toBe("hello");
    expect(textareaState.selectionStart).toBe(0);
    expect(textareaState.selectionEnd).toBe("hello".length);
  });

  it("reports failure when neither path works", async () => {
    setClipboard(undefined);
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
      writable: true,
    });

    await expect(copyToClipboard("hello")).resolves.toBe(false);
  });

  it("leaves no scratch node behind", async () => {
    setClipboard(undefined);
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(true),
      configurable: true,
      writable: true,
    });

    await copyToClipboard("hello");
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("cleans up the scratch node when execCommand throws", async () => {
    setClipboard(undefined);
    Object.defineProperty(document, "execCommand", {
      value: vi.fn(() => {
        throw new Error("copy operation failed");
      }),
      configurable: true,
      writable: true,
    });

    await expect(copyToClipboard("hello")).resolves.toBe(false);
    // Verify the scratch node was removed despite the exception
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("skips the execCommand fallback when a pending write is superseded", async () => {
    let rejectWrite!: (reason?: unknown) => void;
    let current = true;
    setClipboard({
      writeText: vi.fn(
        () =>
          new Promise<void>((_, reject) => {
            rejectWrite = reject;
          }),
      ),
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
      writable: true,
    });

    const pending = copyToClipboard("stale", { isCurrent: () => current });
    current = false;
    rejectWrite(new Error("denied"));

    await expect(pending).resolves.toBe(false);
    expect(execCommand).not.toHaveBeenCalled();
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
  });

  it("mounts the hidden non-tabbable fallback inside an active dialog and calls setSelectionRange", async () => {
    setClipboard(undefined);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const trigger = document.createElement("button");
    dialog.appendChild(trigger);
    document.body.appendChild(dialog);
    trigger.focus();

    let capturedParent: Element | null = null;
    let capturedAriaHidden: string | null = null;
    let capturedTabIndex: number | null = null;
    let setSelectionRangeSpy: ReturnType<typeof vi.spyOn> | undefined;

    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((
      tagName: string,
    ) => {
      const element = originalCreateElement(tagName);
      if (tagName.toLowerCase() === "textarea") {
        setSelectionRangeSpy = vi.spyOn(
          element as HTMLTextAreaElement,
          "setSelectionRange",
        );
      }
      return element;
    }) as typeof document.createElement);

    const execCommand = vi.fn(() => {
      const textarea = dialog.querySelector("textarea");
      if (textarea) {
        capturedParent = textarea.parentElement;
        capturedAriaHidden = textarea.getAttribute("aria-hidden");
        capturedTabIndex = textarea.tabIndex;
      }
      return true;
    });
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
      writable: true,
    });

    try {
      await expect(copyToClipboard("secret-token")).resolves.toBe(true);
      expect(capturedParent).toBe(dialog);
      expect(capturedAriaHidden).toBe("true");
      expect(capturedTabIndex).toBe(-1);
      expect(setSelectionRangeSpy).toHaveBeenCalledWith(
        0,
        "secret-token".length,
      );
      expect(document.activeElement).toBe(trigger);
    } finally {
      dialog.remove();
    }
  });

  it("suppresses stale fallback across separate unguarded calls using global request generation", async () => {
    let rejectFirst!: (reason?: unknown) => void;
    const firstWrite = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    setClipboard({
      writeText: vi.fn((text: string) =>
        text === "first" ? firstWrite : Promise.resolve(),
      ),
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", {
      value: execCommand,
      configurable: true,
      writable: true,
    });

    const first = copyToClipboard("first");
    await expect(copyToClipboard("second")).resolves.toBe(true);
    rejectFirst(new Error("denied"));

    await expect(first).resolves.toBe(false);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("returns false for a superseded native write that later resolves", async () => {
    let resolveFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    setClipboard({
      writeText: vi.fn((text: string) =>
        text === "first" ? firstWrite : Promise.resolve(),
      ),
    });

    const first = copyToClipboard("first");
    await expect(copyToClipboard("second")).resolves.toBe(true);
    resolveFirst();

    await expect(first).resolves.toBe(false);
  });

  it("distinguishes copied, failed, and superseded outcomes in copyToClipboardStatus", async () => {
    let resolveFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    setClipboard({
      writeText: vi.fn((text: string) =>
        text === "first" ? firstWrite : Promise.resolve(),
      ),
    });

    const first = copyToClipboardStatus("first");
    await expect(copyToClipboardStatus("second")).resolves.toBe("copied");
    resolveFirst();
    await expect(first).resolves.toBe("superseded");

    setClipboard(undefined);
    Object.defineProperty(document, "execCommand", {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
      writable: true,
    });
    await expect(copyToClipboardStatus("third")).resolves.toBe("failed");
  });
});
