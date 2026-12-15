import { Fragment } from "react";

/**
 * Splits plain text into text and http(s) link segments. Only `http://` and `https://`
 * candidates are ever considered, and every candidate still has to parse through `new URL`
 * with an http(s) protocol — `javascript:`, `data:`, `vbscript:`, `file:`, `mailto:` and
 * anything else stays plain text. Trailing sentence punctuation and unmatched closing
 * brackets are left out of the link, while balanced brackets and query strings/hashes
 * (SharePoint `/:f:/g/...?e=...`, GitLab `/-/issues/1`) keep working.
 */

export type LinkifiedSegment =
  | { type: "text"; text: string; offset: number }
  | { type: "link"; text: string; href: string; offset: number };

const URL_CANDIDATE = /https?:\/\/\S+/giu;

const TRAILING_PUNCTUATION = new Set([".", ",", ";", ":", "!", "?", "'", '"']);

const CLOSING_BRACKETS = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
]);

function countChar(value: string, wanted: string) {
  let count = 0;
  for (const character of value) if (character === wanted) count += 1;
  return count;
}

/**
 * Finds where a URL candidate really ends: before trailing sentence punctuation and
 * before closing brackets the URL itself never opened. Returns null when what remains
 * is not a valid http(s) URL.
 */
function urlEnd(candidate: string) {
  let end = candidate.length;
  for (;;) {
    const last = candidate.at(end - 1);
    if (last === undefined) return null;
    const slice = () => {
      end -= 1;
    };
    if (TRAILING_PUNCTUATION.has(last)) {
      slice();
      continue;
    }
    const opening = CLOSING_BRACKETS.get(last);
    if (
      opening !== undefined &&
      countChar(candidate.slice(0, end), last) >
        countChar(candidate.slice(0, end), opening)
    ) {
      slice();
      continue;
    }
    break;
  }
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
 * the surrounding `whitespace-pre-*` class decides how they wrap. The anchor styling
 * follows the Documents register's external links (underline offset, focus-visible ring).
 */
export function LinkifiedText({ text }: { text: string }) {
  return linkifyText(text).map((segment) =>
    segment.type === "link" ? (
      <a
        key={segment.offset}
        href={segment.href}
        target="_blank"
        rel="noopener noreferrer"
        className="break-all rounded-sm text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
      >
        {segment.text}
      </a>
    ) : (
      <Fragment key={segment.offset}>{segment.text}</Fragment>
    ),
  );
}
