import { Fragment } from "react";

/**
 * Splits plain text into text and http(s) link segments. Only `http://` and `https://`
 * candidates are ever considered, and every candidate still has to parse through `new URL`
 * with an http(s) protocol — `javascript:`, `data:`, `vbscript:`, `file:`, `mailto:` and
 * anything else stays plain text. Trailing sentence punctuation and unmatched closing
 * brackets are left out of the link, while balanced brackets and query strings/hashes
 * (SharePoint `/:f:/g/...?e=...`, GitLab `/-/issues/1`) keep working. Only printable
 * ASCII counts as URL text, so CJK characters and Unicode punctuation (。、”…) always
 * stay outside the link.
 */

export type LinkifiedSegment =
  | { type: "text"; text: string; offset: number }
  | { type: "link"; text: string; href: string; offset: number };

// ASCII printable characters only: CJK text and Unicode punctuation (。、”…) pasted
// next to a URL end the candidate instead of becoming part of the href.
const URL_CANDIDATE = /https?:\/\/[\x21-\x7e]+/giu;

const TRAILING_PUNCTUATION = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "'",
  '"',
  "*",
  "`",
]);

const CLOSING_BRACKETS = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
  [">", "<"],
]);

const BRACKET_CHARACTERS = new Set([
  ...CLOSING_BRACKETS.keys(),
  ...CLOSING_BRACKETS.values(),
]);

/**
 * Finds where a URL candidate really ends: before trailing sentence punctuation and
 * before closing brackets the URL itself never opened. Returns null when what remains
 * is not a valid http(s) URL.
 */
function urlEnd(candidate: string) {
  // One pass collects the bracket totals; the backward trim then compares each
  // closer against the opens still in the prefix instead of recounting it, so
  // the whole check stays linear.
  const total = new Map<string, number>();
  for (const char of candidate)
    if (BRACKET_CHARACTERS.has(char))
      total.set(char, (total.get(char) ?? 0) + 1);
  const after = new Map<string, number>();
  const inPrefix = (char: string) =>
    (total.get(char) ?? 0) - (after.get(char) ?? 0);

  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1];
    if (TRAILING_PUNCTUATION.has(last)) {
      end -= 1;
      continue;
    }
    const opening = CLOSING_BRACKETS.get(last);
    if (opening !== undefined && inPrefix(last) > inPrefix(opening)) {
      after.set(last, (after.get(last) ?? 0) + 1);
      end -= 1;
      continue;
    }
    break;
  }
  if (end === 0) return null;
  const href = candidate.slice(0, end);
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return end;
}

export function linkifyText(text: string): LinkifiedSegment[] {
  const segments: LinkifiedSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(URL_CANDIDATE)) {
    const start = match.index;
    const end = urlEnd(match[0]);
    if (end === null) continue;
    if (start > lastIndex)
      segments.push({
        type: "text",
        text: text.slice(lastIndex, start),
        offset: lastIndex,
      });
    const href = match[0].slice(0, end);
    segments.push({ type: "link", text: href, href, offset: start });
    // The trimmed punctuation stays in the text: the next slice picks it up again.
    lastIndex = start + end;
  }
  if (lastIndex < text.length)
    segments.push({
      type: "text",
      text: text.slice(lastIndex),
      offset: lastIndex,
    });
  return segments;
}

/**
 * Renders summary text with its URLs as real external links. Newlines stay plain text —
 * the surrounding `whitespace-pre-*` class decides how they wrap. The underline is
 * permanent, not hover-only: link colour alone cannot mark the anchor where --primary
 * matches the surrounding text (WCAG 1.4.1), and the screen-reader label announces
 * the new tab like the project documents lists do.
 */
export function LinkifiedText({
  text,
  newTabLabel,
}: {
  text: string;
  newTabLabel: string;
}) {
  return linkifyText(text).map((segment) =>
    segment.type === "link" ? (
      <a
        key={segment.offset}
        href={segment.href}
        target="_blank"
        rel="noopener noreferrer"
        className="break-all rounded-sm text-primary underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {segment.text}
        <span className="sr-only">({newTabLabel})</span>
      </a>
    ) : (
      <Fragment key={segment.offset}>{segment.text}</Fragment>
    ),
  );
}
