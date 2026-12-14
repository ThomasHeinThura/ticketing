/**
 * Copies text to the clipboard, degrading gracefully outside secure contexts.
 *
 * navigator.clipboard is only defined over HTTPS or on localhost. A self-hosted
 * instance reached over plain HTTP (a normal deployment for this project) has
 * no such API, so the deprecated execCommand path is the only one that works
 * there and is kept deliberately.
 *
 * Returns whether the text made it to the clipboard by either route.
 */
export type CopyToClipboardOptions = {
  /** Called before starting the legacy execCommand fallback; return false to suppress stale writes. */
  isCurrent?: () => boolean;
};

let latestCopyGeneration = 0;

export async function copyToClipboard(
  text: string,
  options?: CopyToClipboardOptions,
): Promise<boolean> {
  const isCurrent = options?.isCurrent ?? (() => true);
  if (!isCurrent()) return false;
  const generation = ++latestCopyGeneration;
  const isLatest = () => generation === latestCopyGeneration && isCurrent();

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permission denied or a transient failure: fall through to the legacy path
      // only while this copy request is still the latest across all callers.
    }
  }

  if (!isLatest()) return false;

  const previousFocus = document.activeElement;
  const host =
    previousFocus instanceof Element
      ? (previousFocus.closest('[role="dialog"], [role="alertdialog"]') ??
        document.body)
      : document.body;
  const scratch = document.createElement("textarea");
  scratch.value = text;
  scratch.setAttribute("readonly", "");
  scratch.setAttribute("aria-hidden", "true");
  scratch.tabIndex = -1;
  // Kept off-screen rather than hidden: execCommand ignores nodes that are not
  // rendered, so display:none or visibility:hidden would break the copy.
  scratch.style.position = "fixed";
  scratch.style.top = "-9999px";
  scratch.style.opacity = "0";
  host.appendChild(scratch);

  try {
    scratch.select();
    scratch.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    scratch.remove();
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }
}
