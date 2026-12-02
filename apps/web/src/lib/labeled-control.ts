/**
 * Combine a control's accessible label with its visible trigger value so WCAG 2.5.3
 * (Label in Name) holds without duplicating identical text across locales.
 */
export function labeledTriggerName(
  label: string | undefined,
  displayText: string,
  locale?: string,
): string | undefined {
  const trimmedLabel = label?.trim();
  if (!trimmedLabel) return undefined;
  const trimmedDisplay = displayText.trim();
  if (
    !trimmedDisplay ||
    trimmedDisplay.toLocaleLowerCase(locale) ===
      trimmedLabel.toLocaleLowerCase(locale)
  ) {
    return trimmedLabel;
  }
  return `${trimmedLabel}: ${trimmedDisplay}`;
}
