# TaskDesk UI and interaction rules

Thomas approved the Balanced button treatment on 13 December 2026. Keep the Kaneo shell, spacing tokens, Geist Variable and Geist Mono. Use shared components from `@taskdesk/ui` on both hosts. A new screen should feel familiar to someone who already knows the work list.

## Reading and layout

| Purpose | Relative type and leading | Use |
| --- | --- | --- |
| Page or create title | `text-xl/7 font-semibold tracking-tight` | One clear heading. Let long titles wrap. |
| Section | `text-base/6 font-semibold tracking-tight` | Group related fields under a short heading. |
| Explanatory text | `text-sm/5.5` | Subtitles and card descriptions. |
| Controls and table text | `text-sm/5` | Keep labels near the input and align related actions. |
| Supporting detail | `text-xs/4.5` | Timestamps and secondary hints. Keep errors and required instructions at body size. |

Use 4px increments. Start with 8px between related controls, 16px inside a group and 24px between groups. Aim for 16px phone and 24–32px desktop outer insets, counting shell padding once. Use dividers between repeated settings rows. Keep board, table and virtual list density intact. Measure long translations before changing a row height.

Use semantic theme pairs for both themes. Use tabular figures for dates, rates, durations and counts. A badge needs a label and a known state. Keep an audit action neutral unless the API supplies the outcome. Leave room around the primary action and separate destructive actions from routine ones.

## Buttons and feedback

Use `Button` for Create, Add, Save, Cancel, Delete, icon actions and submit controls. Use `SaveButton` for mutations with confirmed save feedback and `CopyButton` for values already available to copy. Keep permission checks, lazy loading, user activation and API results authoritative.

- The Balanced pointer press begins on contact, scales to 0.97 over 55ms and releases over 160ms using the shared ease-out curve. Background, border, shadow and scale move together. Keep execution independent of animation completion.
- Keyboard activation and release are immediate. Reduced motion suppresses scale and transitions. Disabled buttons, busy actions and drag gestures must never trigger duplicate work. Preserve a visible focus ring.
- Keep selected, pressed, busy and completed states distinct. Expose busy state to assistive technology. Preserve the action name and space for feedback. Show success only after confirmation. Keep input and offer retry on failure.
- Keep desktop density and expand touch hit areas to at least 44×44 without covering adjacent controls. Do not add vibration or decorative glass. Use the existing overlay and navigation motion rules.
- For email sign-in, allow a formatted paste and verify one complete code once. Respect the server's retry limits. Never auto-confirm a privileged operation. Announce meaningful outcomes instead of reading a countdown every second.

## Resizing

On desktop, drag the right edge of the Agent sidebar or a Projects header. Arrow keys adjust by 8px and Shift plus an arrow adjusts by 32px. Home and End reach the limits. Escape cancels a drag. Double-click or press Enter to restore the default sidebar width or automatic table layout.

The sidebar starts at 240px. Keep at least 560px available for the page on a docked desktop. Below 1024px use the existing drawer. Store only committed dimensions in the browser’s display preferences. Active and deleted projects use separate column widths. Keep horizontal scroll inside the table and avoid changing row order while resizing.

## Review before release

Compare the same task and data before and after. Check direct links, loading, empty, denied, long content, pending, error, retry and reload. Exercise keyboard, screen reader, touch, 200% zoom, narrow widths, forced colors, light, dark and reduced motion. Check focus return, scroll position, visible records and accidental taps. Use [the testing gates](../testing.md) and [motion decisions](design-and-decisions.md#motion-press-feedback). Inspect every changed Linux baseline. Keep incomplete browser, accessibility and performance checks explicit.
