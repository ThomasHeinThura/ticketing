#!/usr/bin/env node
/**
 * check:ui — G1b primitive import boundaries and G1c empty-directory enforcement.
 * `check:ui --raw-elements` additionally enforces G1a's raw JSX element ban.
 *
 * G1c asserts that `apps/web/src/components/ui` is empty after extraction. G1b keeps every
 * live Radix import registered in KNOWN-RADIX.md and rejects new/untracked usage. G1a raw
 * raw element enforcement is enabled explicitly with `--raw-elements` and scans JSX under
 * apps/web, as required by G1a.
 *
 * The rule this enforces: any file that imports `@radix-ui/*` or the bare `radix-ui`
 * umbrella package must be listed in the fixed-column table at the top level
 * `KNOWN-RADIX.md`, naming the exact file and package. A file importing an unlisted
 * package is a HARD FAILURE (an unreviewed Radix dependency crept back in); a table row
 * naming a file/package pair that no longer imports it is also a HARD FAILURE (a stale
 * entry — the table is meant to stay at its true minimum, not accumulate history).
 *
 * KNOWN-RADIX.md's table is deliberately small and fixed-shape: a GFM table with exactly
 * the header `| File | Package | Reason |`, its separator row, and zero or more data rows.
 * Anything else — a missing/renamed column, a malformed row — is a HARD FAILURE rather
 * than a silent partial parse; a tracking file this cannot read is not a tracking file
 * with nothing in it.
 *
 * **Import detection is a real parser, not a regex (issue #255).** Round 2 of #253's Opus
 * review found three resolvable evasions of the regex this used to use, all in the same
 * class as check-deps.mjs's own earlier fix (see that file's header and
 * docs/testing.md): a Unicode escape inside the quoted specifier
 * (the regex saw the literal backslash-u source text, not the decoded string), a comment
 * between the `from`/`import` keyword and the quoted string (the regex's keyword anchor
 * doesn't skip trivia), and a template-literal dynamic import with no substitution
 * (`import(\`radix-ui/slot\`)`, a syntax shape the regex's `["']` alternation never
 * matched at all). check-deps.mjs already established the pattern for this exact class in
 * this repo — parse with `typescript/unstable/ast` via `typescript/unstable/sync`'s `API`
 * and read the parser's own decoded literal text — and this file now follows it. Every one
 * of the three findings, and the general class behind them (any escape form, any trivia
 * placement, any no-substitution template literal), closes for free: `moduleSpecifiersIn`
 * only ever looks at specific AST node shapes (an ImportDeclaration's moduleSpecifier, a
 * dynamic import()/require() call's first argument, …) and reads each one's already-parsed
 * `.text`, so there is no raw source text left for an evasion to hide in. See
 * `moduleSpecifiersIn`'s own comment for the one limit this still has, which is not new.
 *
 * Usage:
 *   node scripts/ci/check-ui.mjs
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";
import { agentShellFrameForPathname } from "../../apps/web/src/lib/agent-shell-routes.ts";
import {
  finish,
  isCode,
  readText,
  rel,
  repoRoot,
  violation,
  walk,
} from "./lib/repo.mjs";

const NAME = "check:ui";
// Read-only import registry retained with the documentation reset. This keeps the
// existing zero-exception boundary without restoring archived agent guidance.
export const KNOWN_RADIX_RELATIVE_PATH = "docs/technical/ui-boundaries.md";

const EXPECTED_HEADER_CELLS = ["File", "Package", "Reason"];

/**
 * True for `@radix-ui/<anything>`, the bare `radix-ui` umbrella package, or any
 * `radix-ui/<subpath>` of it (`radix-ui@1.6.7` ships a `"./*"` wildcard export map, so
 * `radix-ui/slot` etc. are real, resolvable imports of the umbrella package and must be
 * caught the same way as the scoped `@radix-ui/*` case already is).
 */
function isRadixSpecifier(specifier) {
  return (
    specifier === "radix-ui" ||
    specifier.startsWith("radix-ui/") ||
    specifier.startsWith("@radix-ui/")
  );
}

/** True for the Base UI package root and its published subpaths. */
export function isBaseUiSpecifier(specifier) {
  return (
    specifier === "@base-ui/react" || specifier.startsWith("@base-ui/react/")
  );
}

export function isBaseUiBoundaryViolation(relativeFile, specifier) {
  return (
    isBaseUiSpecifier(specifier) && !relativeFile.startsWith("packages/ui/")
  );
}

const LAYOUT_RULES = ["L1", "L2", "L3", "L4", "L6"];
const LAYOUT_BASELINE_RELATIVE_PATH =
  "scripts/ci/check-ui-layout.baseline.json";

const L1_PRIMITIVE_EXCLUSIONS = new Set(
  [
    "scroll-area.tsx",
    "sidebar.tsx",
    "sidebar-shell.tsx",
    "dialog.tsx",
    "sheet.tsx",
    "alert-dialog.tsx",
    "popover.tsx",
    "menu.tsx",
    "select.tsx",
    "combobox.tsx",
    "autocomplete.tsx",
    "command.tsx",
  ].map((file) => `packages/ui/src/components/${file}`),
);

/**
 * Viewport-height utility classes are reserved for application frames, standalone
 * first-run/auth/error pages, and overlay/navigation primitives. Each entry records why
 * that file is allowed to size itself against the viewport; ordinary routed content must
 * fit the shell's content box instead.
 */
const L2_VIEWPORT_ALLOWLIST = new Map(
  Object.entries({
    "apps/web/src/routes/agent/__root.tsx":
      "agent root shell owns the viewport frame",
    "apps/web/src/routes/agent/_layout/_authenticated.tsx":
      "authenticated shell, impersonation frame, and session error state",
    "apps/web/src/components/portal/portal-layout.tsx":
      "portal root shell owns the portal viewport frame",
    "apps/web/src/components/auth/layout.tsx":
      "standalone authentication shell",
    "apps/web/src/main.tsx":
      "pre-router application boot and fatal error fallback",
    "apps/web/src/lib/lazy-retry-error.tsx":
      "standalone route and chunk error page",
    "apps/web/src/components/app-shell/loading-skeleton.tsx":
      "full application shell loading state",
    "apps/web/src/routes/portal/sign-in.tsx": "standalone portal sign-in page",
    "apps/web/src/routes/portal/forgot-password.tsx":
      "standalone portal password-reset request page",
    "apps/web/src/routes/portal/reset-password.tsx":
      "standalone portal password-reset page",
    "apps/web/src/components/portal/accept-invitation.tsx":
      "standalone portal invitation page",
    "apps/web/src/components/portal/portal-not-found.tsx":
      "standalone portal not-found state",
    "apps/web/src/components/portal/portal-root-states.tsx":
      "standalone portal root error and loading states",
    "apps/web/src/components/portal/portal-feature-off.tsx":
      "standalone portal feature-disabled state",
    "packages/ui/src/components/sidebar.tsx":
      "navigation primitive owns its full-height desktop rail and mobile sheet",
    "packages/ui/src/components/sidebar-shell.tsx":
      "sidebar shell primitive frames full-height layouts",
    "packages/ui/src/components/dialog.tsx":
      "overlay primitive may cap its surface to the viewport",
    "packages/ui/src/components/sheet.tsx":
      "overlay primitive may cap its surface to the viewport",
    "packages/ui/src/components/alert-dialog.tsx":
      "overlay primitive may cap its surface to the viewport",
    "packages/ui/src/components/command.tsx":
      "command overlay primitive may cap its surface to the viewport",
  }),
);

const L1_OVERFLOW_TOKENS = new Set([
  "overflow-auto",
  "overflow-y-auto",
  "overflow-scroll",
  "overflow-y-scroll",
]);
const L1_SIZING_TOKENS = new Set(["h-full", "flex-1", "h-svh", "max-h-full"]);
const L2_VIEWPORT_MARKERS = [
  "h-svh",
  "h-screen",
  "min-h-screen",
  "100vh",
  "max-h-svh",
];

function jsxTagText(tagName) {
  if (!tagName) return "";
  if (tagName.kind === ts.SyntaxKind.Identifier) return tagName.text;
  if (tagName.kind === ts.SyntaxKind.PropertyAccessExpression) {
    return `${jsxTagText(tagName.expression)}.${tagName.name.text}`;
  }
  return tagName.getText();
}

function jsxAttribute(node, name) {
  return (node.attributes?.properties ?? []).find(
    (attribute) =>
      attribute.kind === ts.SyntaxKind.JsxAttribute &&
      attribute.name?.text === name,
  );
}

function literalClassFragments(expression) {
  if (!expression) return [];
  switch (expression.kind) {
    case ts.SyntaxKind.StringLiteral:
    case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
      return [expression.text];
    case ts.SyntaxKind.TemplateExpression:
      return [
        expression.head.text,
        ...expression.templateSpans.map((span) => span.literal.text),
      ];
    case ts.SyntaxKind.ParenthesizedExpression:
      return literalClassFragments(expression.expression);
    case ts.SyntaxKind.ConditionalExpression:
      return [
        ...literalClassFragments(expression.whenTrue),
        ...literalClassFragments(expression.whenFalse),
      ];
    case ts.SyntaxKind.BinaryExpression:
      if (expression.operatorToken.kind !== ts.SyntaxKind.PlusToken) return [];
      return [
        ...literalClassFragments(expression.left),
        ...literalClassFragments(expression.right),
      ];
    case ts.SyntaxKind.CallExpression: {
      const callee = expression.expression;
      const utilityMergeCall =
        callee.kind === ts.SyntaxKind.Identifier &&
        (callee.text === "cn" || callee.text === "clsx");
      if (!utilityMergeCall) return [];
      return expression.arguments.flatMap((argument) =>
        literalClassFragments(argument),
      );
    }
    default:
      return [];
  }
}

/** Statically visible Tailwind class tokens on one JSX opening element. */
function classTokensOnJsx(node) {
  const attribute = jsxAttribute(node, "className");
  if (!attribute?.initializer) return new Set();
  const fragments =
    attribute.initializer.kind === ts.SyntaxKind.StringLiteral
      ? [attribute.initializer.text]
      : attribute.initializer.kind === ts.SyntaxKind.JsxExpression
        ? literalClassFragments(attribute.initializer.expression)
        : [];
  return new Set(
    fragments.flatMap((fragment) => fragment.split(/\s+/u)).filter(Boolean),
  );
}

function lineOf(sourceFile, node) {
  return (
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
  );
}

function layoutViolation(rule, sourceFile, node, message) {
  return {
    rule,
    line: lineOf(sourceFile, node),
    message: `line ${lineOf(sourceFile, node)}: ${message}`,
  };
}

/**
 * Reduce a Tailwind candidate to its utility token by stripping responsive/state variant
 * prefixes. Colons inside bracketed arbitrary variants (for example `[&:is(x)]:`) are part
 * of the variant selector, not separators.
 */
export function stripTailwindVariants(token) {
  let base = token.replace(/^!+|!+$/gu, "");
  for (;;) {
    let depth = 0;
    let separator = -1;
    for (let index = 0; index < base.length; index += 1) {
      const character = base[index];
      if (character === "[") depth += 1;
      else if (character === "]" && depth > 0) depth -= 1;
      else if (character === ":" && depth === 0) {
        separator = index;
        break;
      }
    }
    if (separator < 0) return base.replace(/^!+|!+$/gu, "");
    base = base.slice(separator + 1).replace(/^!+|!+$/gu, "");
  }
}

function strippedClassTokens(tokens) {
  return new Set([...tokens].map((token) => stripTailwindVariants(token)));
}

function hasAnyToken(tokens, choices) {
  for (const token of tokens) {
    if (choices.has(token)) return token;
  }
  return null;
}

function viewportMarkerIn(tokens) {
  for (const token of tokens) {
    if (
      L2_VIEWPORT_MARKERS.some(
        (marker) => token === marker || token.includes(marker),
      )
    ) {
      return token;
    }
  }
  return null;
}

const INLINE_VIEWPORT_HEIGHT_PATTERN = /100(?:s|d|l)?vh/u;
const INLINE_HEIGHT_PROPERTIES = new Set(["height", "minHeight", "maxHeight"]);

/** Literal viewport heights hidden in a JSX style object, which class-token scans cannot see. */
function inlineViewportHeight(node) {
  const attribute = jsxAttribute(node, "style");
  const expression = attribute?.initializer?.expression;
  if (
    !expression ||
    expression.kind !== ts.SyntaxKind.ObjectLiteralExpression
  ) {
    return null;
  }
  for (const property of expression.properties) {
    if (property.kind !== ts.SyntaxKind.PropertyAssignment) continue;
    const name = property.name;
    const propertyName =
      name?.kind === ts.SyntaxKind.Identifier ||
      name?.kind === ts.SyntaxKind.StringLiteral
        ? name.text
        : null;
    if (!propertyName || !INLINE_HEIGHT_PROPERTIES.has(propertyName)) continue;
    const initializer = property.initializer;
    if (
      (initializer.kind === ts.SyntaxKind.StringLiteral ||
        initializer.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) &&
      INLINE_VIEWPORT_HEIGHT_PATTERN.test(initializer.text)
    ) {
      return {
        node: initializer,
        propertyName,
        value: initializer.text,
      };
    }
  }
  return null;
}

function jsxAncestorElements(node) {
  const ancestors = [];
  for (let current = node.parent; current; current = current.parent) {
    if (current.kind === ts.SyntaxKind.JsxElement) {
      ancestors.push(current.openingElement);
    }
  }
  return ancestors;
}

function agentRoutePathnameFromFile(relativeFile) {
  const prefix = "apps/web/src/routes/agent/_layout/_authenticated/agent/";
  if (!relativeFile.startsWith(prefix)) return null;
  const withoutExtension = relativeFile
    .slice(prefix.length)
    .replace(/\.tsx?$/u, "");
  const segments = withoutExtension
    .split(/[/.]/u)
    .filter(Boolean)
    .map((segment) => (segment.endsWith("_") ? segment.slice(0, -1) : segment))
    .filter((segment) => segment !== "index");
  return `/agent${segments.length > 0 ? `/${segments.join("/")}` : ""}`;
}

function isL6FallbackRoute(relativeFile) {
  const pathname = agentRoutePathnameFromFile(relativeFile);
  return (
    pathname !== null && agentShellFrameForPathname(pathname) === "workspace"
  );
}

/**
 * Static layout violations in one parsed TSX source file. This deliberately shares no
 * state or exemptions with the raw-element gate: L4 is ratcheted separately, while G1a's
 * stricter raw-control semantics remain untouched.
 */
function layoutViolationsInSourceFile(sourceFile, relativeFile) {
  const violations = [];
  const appSource = relativeFile.startsWith("apps/web/src/");
  const l6Route = isL6FallbackRoute(relativeFile);

  function visit(node) {
    if (
      node.kind === ts.SyntaxKind.JsxOpeningElement ||
      node.kind === ts.SyntaxKind.JsxSelfClosingElement
    ) {
      const tokens = classTokensOnJsx(node);
      const baseTokens = strippedClassTokens(tokens);
      const tag = jsxTagText(node.tagName);

      if (!L1_PRIMITIVE_EXCLUSIONS.has(relativeFile)) {
        const overflowToken = hasAnyToken(baseTokens, L1_OVERFLOW_TOKENS);
        const sizingToken = hasAnyToken(baseTokens, L1_SIZING_TOKENS);
        if (
          overflowToken &&
          sizingToken &&
          !hasJsxAttribute(node, "data-scroll-owner")
        ) {
          violations.push(
            layoutViolation(
              "L1",
              sourceFile,
              node,
              `\`${overflowToken}\` with \`${sizingToken}\` creates a scroll owner but has no data-scroll-owner attribute.`,
            ),
          );
        }
      }

      if (!L2_VIEWPORT_ALLOWLIST.has(relativeFile)) {
        const viewportToken = viewportMarkerIn(baseTokens);
        if (viewportToken) {
          violations.push(
            layoutViolation(
              "L2",
              sourceFile,
              node,
              `\`${viewportToken}\` sizes routed content from the viewport outside the shell/standalone allowlist.`,
            ),
          );
        }
        const inlineHeight = inlineViewportHeight(node);
        if (inlineHeight) {
          violations.push(
            layoutViolation(
              "L2",
              sourceFile,
              inlineHeight.node,
              `\`${inlineHeight.propertyName}: ${inlineHeight.value}\` sizes routed content from the viewport outside the shell/standalone allowlist.`,
            ),
          );
        }
      }

      if (appSource && tag === "Table") {
        if (!hasJsxAttribute(node, "scrollLabel")) {
          violations.push(
            layoutViolation(
              "L3",
              sourceFile,
              node,
              "<Table> has no scrollLabel; its horizontal scroll region cannot expose an accessible label.",
            ),
          );
        }
        const wrapper = jsxAncestorElements(node).find((ancestor) => {
          const ancestorTokens = strippedClassTokens(
            classTokensOnJsx(ancestor),
          );
          return (
            ancestorTokens.has("overflow-x-auto") ||
            ancestorTokens.has("overflow-auto")
          );
        });
        if (wrapper) {
          violations.push(
            layoutViolation(
              "L3",
              sourceFile,
              node,
              "<Table> is wrapped in an overflow-x ancestor, creating a second horizontal scroll owner.",
            ),
          );
        }
      }

      if (appSource && tag === "label") {
        violations.push(
          layoutViolation(
            "L4",
            sourceFile,
            node,
            "raw <label>; use the shared Label or FormLabel primitive.",
          ),
        );
      }
      if (
        appSource &&
        tag === "p" &&
        jsxStringAttribute(node, "role") === "alert"
      ) {
        violations.push(
          layoutViolation(
            "L4",
            sourceFile,
            node,
            'raw <p role="alert">; use Alert or FormMessage.',
          ),
        );
      }

      if (l6Route && tag === "Layout.Header") {
        violations.push(
          layoutViolation(
            "L6",
            sourceFile,
            node,
            "this /agent fallback route renders Layout.Header even though WorkspaceLayout already provides the shell header.",
          ),
        );
      }
    }
    node.forEachChild(visit);
  }

  visit(sourceFile);
  return violations;
}

/** Layout violations in a source string, parsed through the same TypeScript parser as the gate. */
export function layoutViolationsIn(source, relativeFile) {
  return withAdHocSourceFile(source, "tsx", (sourceFile) =>
    layoutViolationsInSourceFile(sourceFile, relativeFile),
  );
}

function emptyLayoutCounts() {
  return Object.fromEntries(LAYOUT_RULES.map((rule) => [rule, {}]));
}

function sortedLayoutCounts(counts) {
  const sorted = emptyLayoutCounts();
  for (const rule of LAYOUT_RULES) {
    for (const file of Object.keys(counts[rule] ?? {}).sort()) {
      const count = counts[rule][file];
      if (count > 0) sorted[rule][file] = count;
    }
  }
  return sorted;
}

function normalizeLayoutBaseline(value) {
  const normalized = emptyLayoutCounts();
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("baseline must be a JSON object");
  }
  for (const rule of LAYOUT_RULES) {
    const entries = value[rule] ?? {};
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
      throw new Error(`baseline ${rule} must be an object keyed by file`);
    }
    for (const [file, count] of Object.entries(entries)) {
      if (!Number.isInteger(count) || count < 0) {
        throw new Error(
          `baseline ${rule} ${file} must be a nonnegative integer`,
        );
      }
      if (count > 0) normalized[rule][file] = count;
    }
  }
  return normalized;
}

/**
 * Ratchet comparison: anything new, or a count above the recorded allowance, fails;
 * shrinkage is only reported so the baseline can be tightened in the same PR.
 */
export function checkLayoutAgainstBaseline(actualCounts, baselineCounts) {
  const failures = [];
  const notices = [];
  for (const rule of LAYOUT_RULES) {
    const actualFiles = actualCounts[rule] ?? {};
    const baselineFiles = baselineCounts[rule] ?? {};
    for (const file of [
      ...new Set([...Object.keys(actualFiles), ...Object.keys(baselineFiles)]),
    ].sort()) {
      const actual = actualFiles[file] ?? 0;
      const baseline = baselineFiles[file] ?? 0;
      if (actual > baseline) failures.push({ rule, file, actual, baseline });
      if (actual < baseline) notices.push({ rule, file, actual, baseline });
    }
  }
  return { failures, notices };
}

/**
 * Shrink-only comparison of two checked-in ratchet baselines. A branch may reduce or
 * remove an allowance, but may never raise one above the base revision's count.
 */
export function checkLayoutBaselineRatchet(currentBaseline, baseBaseline) {
  const failures = [];
  const notices = [];
  for (const rule of LAYOUT_RULES) {
    const currentFiles = currentBaseline[rule] ?? {};
    const baseFiles = baseBaseline[rule] ?? {};
    for (const file of [
      ...new Set([...Object.keys(currentFiles), ...Object.keys(baseFiles)]),
    ].sort()) {
      const current = currentFiles[file] ?? 0;
      const base = baseFiles[file] ?? 0;
      if (current > base) failures.push({ rule, file, current, base });
      if (current < base) notices.push({ rule, file, current, base });
    }
  }
  return { failures, notices };
}

function countLayoutViolations(violations) {
  const counts = emptyLayoutCounts();
  const violationsByFile = new Map();
  for (const item of violations) {
    counts[item.rule][item.file] = (counts[item.rule][item.file] ?? 0) + 1;
    if (!violationsByFile.has(item.file)) violationsByFile.set(item.file, []);
    violationsByFile.get(item.file).push(item);
  }
  return { counts, violationsByFile };
}

function layoutSourceFile(relative) {
  if (!/\.(ts|tsx)$/u.test(relative)) return false;
  if (/\.(test|stories)\.[^.]+$/u.test(relative)) return false;
  return (
    relative.startsWith("apps/web/src/") ||
    relative.startsWith("packages/ui/src/components/")
  );
}

function layoutScanSourceFile(relative) {
  return layoutSourceFile(relative) || portalScanSourceFile(relative);
}

function portalScanSourceFile(relative) {
  if (!/\.(ts|tsx)$/u.test(relative)) return false;
  if (/\.(test|stories)\.[^.]+$/u.test(relative)) return false;
  return (
    relative.startsWith("apps/web/src/") ||
    relative.startsWith("packages/ui/src/")
  );
}

/** Parse portal.css `@source not` directives into repo-relative excluded paths. */
export function parsePortalSourceExclusions(
  css,
  baseDirectory = "apps/web/src",
) {
  const exclusions = [];
  for (const match of css.matchAll(/@source\s+not\s+["']([^"']+)["']/gu)) {
    const specifier = match[1];
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
    exclusions.push(
      path.posix.normalize(path.posix.join(baseDirectory, specifier)),
    );
  }
  return [...new Set(exclusions)].sort();
}

function portalUtilityScanFile(relative, exclusions) {
  if (!portalScanSourceFile(relative)) return false;
  return !exclusions.some(
    (exclusion) =>
      relative === exclusion || relative.startsWith(`${exclusion}/`),
  );
}

/** Added/removed utility-token delta between two unique token sets. */
export function portalUtilityTokenDelta(currentTokens, baseTokens) {
  const added = [...currentTokens]
    .filter((token) => !baseTokens.has(token))
    .sort();
  const removedCount = [...baseTokens].filter(
    (token) => !currentTokens.has(token),
  ).length;
  return { total: currentTokens.size, added, removedCount };
}

export function portalUtilityTokenDeltaForExclusions(
  baseCss,
  currentCss,
  tokensByPath,
) {
  const collect = (css) => {
    const tokens = new Set();
    const exclusions = parsePortalSourceExclusions(css);
    for (const [relative, fileTokens] of tokensByPath) {
      if (!portalUtilityScanFile(relative, exclusions)) continue;
      for (const token of fileTokens) tokens.add(token);
    }
    return tokens;
  };
  return portalUtilityTokenDelta(collect(currentCss), collect(baseCss));
}

function gitBlobHash(source) {
  const buffer = Buffer.from(source, "utf8");
  return createHash("sha1")
    .update(`blob ${buffer.length}\0`)
    .update(buffer)
    .digest("hex");
}

function gitResult(arguments_, cwd = repoRoot) {
  return spawnSync("git", arguments_, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function isMissingGitPathResult(result) {
  return (
    /exists on disk, but not in/u.test(result.stderr) ||
    /does not exist in/u.test(result.stderr) ||
    /pathspec .* did not match/u.test(result.stderr)
  );
}

function baseRefCandidates() {
  const candidates = [];
  if (process.env.GITHUB_BASE_REF) {
    candidates.push(`origin/${process.env.GITHUB_BASE_REF}`);
  }
  candidates.push("origin/main", "HEAD");
  return [...new Set(candidates)];
}

function gitShowAtFirstRef(relativePath) {
  let sawInvalidRef = false;
  for (const ref of baseRefCandidates()) {
    const result = gitResult(["show", `${ref}:${relativePath}`]);
    if (result.status === 0) return { ...result, ref, missing: false };
    if (isMissingGitPathResult(result)) {
      return { ...result, ref, missing: true };
    }
    sawInvalidRef = true;
  }
  return {
    status: 1,
    stdout: "",
    stderr: "",
    ref: null,
    missing: false,
    sawInvalidRef,
  };
}

function resolveBaseRef() {
  for (const ref of baseRefCandidates()) {
    const result = gitResult(["rev-parse", "--verify", `${ref}^{commit}`]);
    if (result.status === 0) return ref;
  }
  return null;
}

function collectUtilityTokensInSourceFile(sourceFile) {
  const tokens = new Set();
  const collect = (node) => {
    if (
      node.kind === ts.SyntaxKind.JsxOpeningElement ||
      node.kind === ts.SyntaxKind.JsxSelfClosingElement
    ) {
      for (const token of classTokensOnJsx(node)) tokens.add(token);
    }
    node.forEachChild(collect);
  };
  collect(sourceFile);
  return tokens;
}

function collectUtilityTokensInSources(entries) {
  const dir = mkdtempSync(path.join(tmpdir(), "check-ui-portal-base-"));
  try {
    const files = [];
    for (const [index, entry] of entries.entries()) {
      const file = path.join(dir, `fixture-${index}.tsx`);
      writeFileSync(file, entry.source);
      files.push(file);
    }
    if (files.length === 0) return entries.map(() => new Set());
    const api = new API({ cwd: dir });
    try {
      const snapshot = api.updateSnapshot({ openFiles: files });
      try {
        return files.map((file) => {
          const project = snapshot.getDefaultProjectForFile(file);
          const sourceFile = project?.program.getSourceFile(file);
          return sourceFile
            ? collectUtilityTokensInSourceFile(sourceFile)
            : new Set();
        });
      } finally {
        snapshot.dispose();
      }
    } finally {
      api.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function portalUtilityTokensAtBaseRef(
  ref,
  exclusions,
  currentTokensByHash,
  cwd = repoRoot,
) {
  const basePortalCss = gitResult(
    ["show", `${ref}:apps/web/src/portal.css`],
    cwd,
  );
  const baseExclusions =
    basePortalCss.status === 0
      ? parsePortalSourceExclusions(basePortalCss.stdout)
      : exclusions;
  const tree = gitResult(
    ["ls-tree", "-r", ref, "--", "apps/web/src", "packages/ui/src"],
    cwd,
  );
  if (tree.status !== 0) return null;
  const entries = [];
  const unchangedTokens = [];
  for (const line of tree.stdout.split("\n")) {
    const match = /^\d+ blob ([0-9a-f]{40})\t(.+)$/u.exec(line);
    if (!match) continue;
    const [, hash, relative] = match;
    if (!portalUtilityScanFile(relative, baseExclusions)) continue;
    if (currentTokensByHash.has(hash)) {
      unchangedTokens.push(currentTokensByHash.get(hash));
    } else {
      entries.push({ hash, relative });
    }
  }

  const fetched = [];
  for (const entry of entries) {
    const shown = gitResult(["show", `${ref}:${entry.relative}`], cwd);
    if (shown.status !== 0) return null;
    fetched.push({ ...entry, source: shown.stdout });
  }
  const parsed = collectUtilityTokensInSources(fetched);
  const tokens = new Set();
  for (const tokenSet of unchangedTokens) {
    for (const token of tokenSet) tokens.add(token);
  }
  for (const tokenSet of parsed) {
    for (const token of tokenSet) tokens.add(token);
  }
  return tokens;
}

function parseLayoutArguments(arguments_) {
  const options = {
    baselinePath: path.join(repoRoot, LAYOUT_BASELINE_RELATIVE_PATH),
    writeBaseline: false,
    unknown: [],
  };
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--layout") continue;
    if (argument === "--write-layout-baseline") {
      options.writeBaseline = true;
      continue;
    }
    if (argument === "--layout-baseline") {
      const value = arguments_[index + 1];
      if (!value || value.startsWith("--")) {
        options.unknown.push("--layout-baseline without a path");
      } else {
        options.baselinePath = path.resolve(repoRoot, value);
        index += 1;
      }
      continue;
    }
    if (argument.startsWith("--layout-baseline=")) {
      options.baselinePath = path.resolve(
        repoRoot,
        argument.slice("--layout-baseline=".length),
      );
      continue;
    }
    options.unknown.push(argument);
  }
  return options;
}

async function runLayoutCheck(options) {
  const failures = [];
  const allViolations = [];
  const portalUtilityTokens = new Set();
  const portalUtilityTokensByHash = new Map();
  const warnings = [];

  let portalExclusions = [];
  try {
    portalExclusions = parsePortalSourceExclusions(
      await readText(path.join(repoRoot, "apps/web/src/portal.css")),
    );
  } catch (error) {
    warnings.push(
      `portal utility scan: apps/web/src/portal.css could not be read (${error.code ?? error.message}); scanning without source exclusions (advisory only).`,
    );
  }

  const files = (await walk(repoRoot, isCode)).filter((absolute) =>
    layoutScanSourceFile(rel(absolute)),
  );
  const api = new API({ cwd: repoRoot });
  try {
    const snapshot = api.updateSnapshot({ openFiles: files });
    try {
      for (const absolute of files) {
        const relative = rel(absolute);
        const project = snapshot.getDefaultProjectForFile(absolute);
        const sourceFile = project?.program.getSourceFile(absolute);
        const diagnostics = sourceFile
          ? project.program.getSyntacticDiagnostics(absolute)
          : [];
        if (!sourceFile || diagnostics.length > 0) {
          if (layoutSourceFile(relative)) {
            failures.push(
              violation(
                relative,
                "could not be parsed; whether it violates the layout rules cannot be proven.",
              ),
            );
          }
          continue;
        }
        if (layoutSourceFile(relative)) {
          for (const item of layoutViolationsInSourceFile(
            sourceFile,
            relative,
          )) {
            allViolations.push({ ...item, file: relative });
          }
        }
        if (portalUtilityScanFile(relative, portalExclusions)) {
          const fileTokens = collectUtilityTokensInSourceFile(sourceFile);
          for (const token of fileTokens) portalUtilityTokens.add(token);
          const sourceText = sourceFile.text ?? sourceFile.getFullText();
          if (typeof sourceText === "string") {
            const hash = gitBlobHash(sourceText);
            if (!portalUtilityTokensByHash.has(hash)) {
              portalUtilityTokensByHash.set(hash, fileTokens);
            }
          }
        }
      }
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }

  const { counts: actualCounts, violationsByFile } =
    countLayoutViolations(allViolations);
  const baseRef = resolveBaseRef();
  if (baseRef) {
    const basePortalTokens = portalUtilityTokensAtBaseRef(
      baseRef,
      portalExclusions,
      portalUtilityTokensByHash,
    );
    if (basePortalTokens) {
      const delta = portalUtilityTokenDelta(
        portalUtilityTokens,
        basePortalTokens,
      );
      const samples = delta.added.slice(0, 20);
      warnings.push(
        `portal utility scan: ${delta.total} unique class token(s); +${delta.added.length} added/-${delta.removedCount} removed vs ${baseRef} (advisory only).` +
          (samples.length > 0 ? ` Added samples: ${samples.join(", ")}` : ""),
      );
    } else {
      warnings.push(
        `portal utility scan: ${portalUtilityTokens.size} unique class token(s); base token set at ${baseRef} was unreadable, so no delta is available (advisory only).`,
      );
    }
  } else {
    warnings.push(
      `portal utility scan: ${portalUtilityTokens.size} unique class token(s); no base git ref is available, so no delta is available (advisory only).`,
    );
  }

  if (options.writeBaseline) {
    const generated = {
      version: 1,
      ...sortedLayoutCounts(actualCounts),
    };
    await writeFile(
      options.baselinePath,
      `${JSON.stringify(generated, null, "\t")}\n`,
      "utf8",
    );
    finish({
      name: "check:ui:layout",
      failures,
      warnings,
      ok: `layout baseline written to ${rel(options.baselinePath)}.`,
    });
    return;
  }

  let baseline;
  try {
    baseline = normalizeLayoutBaseline(
      JSON.parse(await readText(options.baselinePath)),
    );
  } catch (error) {
    failures.push(
      violation(
        LAYOUT_BASELINE_RELATIVE_PATH,
        `could not be read or parsed (${error.code ?? error.message}).`,
      ),
    );
    finish({ name: "check:ui:layout", failures, warnings });
    return;
  }

  const comparison = checkLayoutAgainstBaseline(actualCounts, baseline);
  for (const notice of comparison.notices) {
    warnings.push(
      `${notice.rule} ${notice.file}: ${notice.actual} violation(s), below the baseline's ${notice.baseline}; tighten the baseline.`,
    );
  }
  for (const failure of comparison.failures) {
    const details = (violationsByFile.get(failure.file) ?? [])
      .filter((item) => item.rule === failure.rule)
      .slice(0, 5)
      .map((item) => item.message)
      .join("\n      ");
    failures.push(
      violation(
        failure.file,
        `${failure.rule}: ${failure.actual} violation(s), but the baseline allows ${failure.baseline}.` +
          (details ? `\n      ${details}` : ""),
      ),
    );
  }

  const baseBaselineResult = gitShowAtFirstRef(LAYOUT_BASELINE_RELATIVE_PATH);
  if (baseBaselineResult.status === 0) {
    try {
      const baseBaseline = normalizeLayoutBaseline(
        JSON.parse(baseBaselineResult.stdout),
      );
      const ratchet = checkLayoutBaselineRatchet(baseline, baseBaseline);
      for (const notice of ratchet.notices) {
        warnings.push(
          `${notice.rule} ${notice.file}: baseline allowance shrank from ${notice.base} at ${baseBaselineResult.ref} to ${notice.current}.`,
        );
      }
      for (const failure of ratchet.failures) {
        failures.push(
          violation(
            LAYOUT_BASELINE_RELATIVE_PATH,
            `shrink-only ratchet: ${failure.rule} ${failure.file} allows ${failure.current}, above the ${failure.base} allowed at ${baseBaselineResult.ref}. Remove the violations instead of raising the baseline.`,
          ),
        );
      }
    } catch (error) {
      failures.push(
        violation(
          LAYOUT_BASELINE_RELATIVE_PATH,
          `base revision ${baseBaselineResult.ref} has a malformed layout baseline (${error.message}); the shrink-only ratchet cannot be proven.`,
        ),
      );
    }
  } else if (baseBaselineResult.missing) {
    warnings.push(
      `base layout baseline is absent at ${baseBaselineResult.ref}; shrink-only ratchet skipped for the change that introduces it.`,
    );
  } else {
    warnings.push(
      "base layout baseline could not be read from origin/main or HEAD; shrink-only ratchet skipped.",
    );
  }

  finish({
    name: "check:ui:layout",
    failures,
    warnings,
    ok: "0 layout violations above the ratchet baseline.",
  });
}

const RAW_ELEMENT_TAGS = new Set([
  "button",
  "input",
  "select",
  "textarea",
  "dialog",
]);

/**
 * The library `Input` still renders the browser's own control for these types; the shared
 * DateField, Checkbox and RadioGroup primitives replace them.
 */
const NATIVE_PICKER_INPUT_TYPES = new Set([
  "date",
  "time",
  "datetime-local",
  "month",
  "week",
  "color",
  "range",
  "checkbox",
  "radio",
]);

/** Interactive hosts whose `title` shows the browser's native tooltip; use ActionTooltip. */
const TITLED_INTERACTIVE_TAGS = new Set([
  "a",
  "Button",
  "Link",
  "SidebarMenuButton",
  "SidebarMenuSubButton",
  "PopoverTrigger",
  "DropdownMenuTrigger",
  "Switch",
  "Checkbox",
  "Toggle",
  "ToggleGroupItem",
  "TabsTrigger",
  "MenuItem",
  "DropdownMenuItem",
]);

function jsxStringAttribute(node, name) {
  for (const attribute of node.attributes?.properties ?? []) {
    if (
      attribute.kind !== ts.SyntaxKind.JsxAttribute ||
      attribute.name?.text !== name
    )
      continue;
    const initializer = attribute.initializer;
    if (!initializer) return "";
    if (initializer.kind === ts.SyntaxKind.StringLiteral)
      return initializer.text;
    if (
      initializer.kind === ts.SyntaxKind.JsxExpression &&
      initializer.expression &&
      (initializer.expression.kind === ts.SyntaxKind.StringLiteral ||
        initializer.expression.kind ===
          ts.SyntaxKind.NoSubstitutionTemplateLiteral)
    )
      return initializer.expression.text;
    return null;
  }
  return undefined;
}

/** The native-control label for a JSX element, or undefined when it is not one. */
function nativeControlTag(node) {
  const tag = node.tagName;
  if (tag?.kind !== ts.SyntaxKind.Identifier) return undefined;
  if (RAW_ELEMENT_TAGS.has(tag.text)) return tag.text;
  if (tag.text === "Input") {
    const type = jsxStringAttribute(node, "type");
    if (type && NATIVE_PICKER_INPUT_TYPES.has(type))
      return `Input type="${type}"`;
  }
  if (
    TITLED_INTERACTIVE_TAGS.has(tag.text) &&
    jsxStringAttribute(node, "title") !== undefined
  )
    return `${tag.text} title`;
  return undefined;
}

function hasJsxAttribute(node, name) {
  return (node.attributes?.properties ?? []).some(
    (attribute) =>
      attribute.kind === ts.SyntaxKind.JsxAttribute &&
      attribute.name?.text === name,
  );
}

function hasMeaningfulJsxChildren(jsxElement) {
  return jsxElement.children.some((child) => {
    if (child.kind === ts.SyntaxKind.JsxText) {
      return child.getText().trim().length > 0;
    }
    if (child.kind === ts.SyntaxKind.JsxExpression) {
      return child.expression !== undefined;
    }
    return true;
  });
}

/**
 * Return native form/dialog elements, library inputs that render a native picker, native `title`
 * tooltips on interactive hosts, and bare `<SelectValue />` elements without `<Select items={...}>`
 * or formatted children in a parsed TSX source file. The only exemption is a single immediately
 * preceding `// ui-exempt: <reason>` line; consuming the comment once prevents one marker from
 * excusing multiple findings.
 */
function rawElementsInSourceFile(sourceFile) {
  const found = [];
  const consumedExemptionLines = new Set();
  const text = sourceFile.text;

  function recordIfUnexempt(node, tag) {
    const start = node.getStart(sourceFile);
    const line = sourceFile.getLineAndCharacterOfPosition(start).line;
    const lineStart = text.lastIndexOf("\n", start - 1) + 1;
    const previousLineEnd = Math.max(0, lineStart - 1);
    const previousLineStart = text.lastIndexOf("\n", previousLineEnd - 1) + 1;
    const previousLine = text.slice(previousLineStart, previousLineEnd);
    const exemption = /^\s*\/\/\s*ui-exempt:\s*\S.*$/.exec(previousLine);
    if (exemption && !consumedExemptionLines.has(line - 1)) {
      consumedExemptionLines.add(line - 1);
    } else {
      found.push({
        tag,
        line: line + 1,
      });
    }
  }

  function visit(node, selectHasItems = false) {
    let nextSelectHasItems = selectHasItems;
    if (
      node.kind === ts.SyntaxKind.JsxElement &&
      node.openingElement.tagName?.kind === ts.SyntaxKind.Identifier &&
      node.openingElement.tagName.text === "Select"
    ) {
      nextSelectHasItems = hasJsxAttribute(node.openingElement, "items");
    }

    if (
      node.kind === ts.SyntaxKind.JsxOpeningElement ||
      node.kind === ts.SyntaxKind.JsxSelfClosingElement
    ) {
      const nativeTag = nativeControlTag(node);
      if (nativeTag) {
        recordIfUnexempt(node, nativeTag);
      } else if (
        node.tagName?.kind === ts.SyntaxKind.Identifier &&
        node.tagName.text === "SelectValue" &&
        !selectHasItems &&
        !hasJsxAttribute(node, "children") &&
        (node.kind === ts.SyntaxKind.JsxSelfClosingElement ||
          !hasMeaningfulJsxChildren(node.parent))
      ) {
        recordIfUnexempt(node, "SelectValue");
      }
    }
    node.forEachChild((child) => visit(child, nextSelectHasItems));
  }

  visit(sourceFile);
  return found;
}

/** The decoded string value of a specifier node, or undefined when it is not a plain
 * string/no-substitution-template literal. Reading the parser's own `.text` — rather than
 * slicing the raw source the way a regex would — is what closes the escape-sequence
 * evasion (#255 finding 1): the parser has already turned `"\u{72}adix-ui/slot"` into the
 * real string `radix-ui/slot` by the time this reads it, the same as the JS engine does at
 * runtime, instead of comparing the literal backslash-u source text.
 */
function literalSpecifierText(node) {
  if (!node) return undefined;
  return node.kind === ts.SyntaxKind.StringLiteral ||
    node.kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral
    ? node.text
    : undefined;
}

/**
 * Every statically-determinable module specifier a source file's real import/export/
 * require syntax resolves to, as `{ specifier, line }`, in document order.
 *
 * Walking the parsed AST rather than matching source text is what closes #255's other two
 * evasions: a comment between the `from`/`import` keyword and the quoted string is trivia
 * the grammar already skips no matter where it sits (finding 2), and a template-literal
 * dynamic import with no substitution (finding 3) parses to a NoSubstitutionTemplateLiteral
 * node, handled by `literalSpecifierText` exactly like an ordinary string literal.
 *
 * Accepted limit, unchanged from the regex this replaces and the same class check-deps.mjs
 * already documents for itself: a specifier built from anything other than a plain string
 * or no-substitution-template literal — a variable, a template literal WITH a substitution,
 * string concatenation — cannot be resolved to a specifier at all. An import genuinely
 * computed at runtime was never caught by the old regex either, and still isn't; it also
 * still cannot be proven to be a Radix package unless the file's own literal text says so.
 */
export function moduleSpecifiersIn(sourceFile) {
  const found = [];
  const add = (node) => {
    const specifier = literalSpecifierText(node);
    if (specifier === undefined) return;
    found.push({
      specifier,
      line:
        sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
          .line + 1,
    });
  };

  function visit(node) {
    switch (node.kind) {
      case ts.SyntaxKind.ImportDeclaration:
      case ts.SyntaxKind.ExportDeclaration:
        if (node.moduleSpecifier) add(node.moduleSpecifier);
        break;
      case ts.SyntaxKind.ImportEqualsDeclaration:
        if (
          node.moduleReference?.kind === ts.SyntaxKind.ExternalModuleReference
        ) {
          add(node.moduleReference.expression);
        }
        break;
      case ts.SyntaxKind.ImportType:
        // Type-position `import(...)` — `export type Y = import("radix-ui").X` and the
        // JSDoc `@typedef {import("radix-ui").X}` form both parse to this node.
        if (node.argument?.kind === ts.SyntaxKind.LiteralType) {
          add(node.argument.literal);
        }
        break;
      case ts.SyntaxKind.CallExpression: {
        const callee = node.expression;
        const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
        // Opus review (#413 F1): a bare `require("x")` and a member-call form like
        // `module.require("x")` are both real at runtime in CommonJS. The old regex
        // caught the member-call form (`\brequire\s*\(` doesn't care what precedes it);
        // matching only a bare `Identifier` callee here was a real regression against it.
        // `(require)("x")` and a renamed import (`createRequire(...)("x")`) stay INSIDE
        // the documented accepted limit (i.e. still uncaught misses), same as before
        // this fix.
        const isRequire =
          (callee.kind === ts.SyntaxKind.Identifier &&
            callee.text === "require") ||
          (callee.kind === ts.SyntaxKind.PropertyAccessExpression &&
            callee.name.text === "require");
        if (isDynamicImport || isRequire) add(node.arguments[0]);
        break;
      }
      default:
        break;
    }
    node.forEachChild(visit);
  }
  visit(sourceFile);
  return found;
}

/**
 * Parse a raw source string into a real TypeScript AST, for `radixImportsIn`'s unit tests
 * only — `main()` below never calls this. The API this gate is built on
 * (`typescript/unstable/sync`) parses files on disk, not in-memory strings, and a unit
 * test's fixture is a string; a fresh scratch directory and a short-lived API instance per
 * call give it a real file to parse without leaving anything behind or touching the real
 * repository tree. `main()` instead opens every real file in one batch (see below) — one
 * spawned parser process for the whole repo scan, not one per file.
 */
function withAdHocSourceFile(source, extension, inspect) {
  const dir = mkdtempSync(path.join(tmpdir(), "check-ui-scratch-"));
  try {
    const file = path.join(dir, `fixture.${extension}`);
    writeFileSync(file, source);
    const api = new API({ cwd: dir });
    try {
      const snapshot = api.updateSnapshot({ openFiles: [file] });
      try {
        const project = snapshot.getDefaultProjectForFile(file);
        const sourceFile = project?.program.getSourceFile(file);
        if (!sourceFile) {
          throw new Error(`could not parse fixture source (${file})`);
        }
        return inspect(sourceFile);
      } finally {
        snapshot.dispose();
      }
    } finally {
      api.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseAdHoc(source) {
  return withAdHocSourceFile(source, "ts", moduleSpecifiersIn);
}

/** Every Radix/radix-ui module specifier imported anywhere in the given source text. */
export function radixImportsIn(source) {
  return parseAdHoc(source)
    .map(({ specifier }) => specifier)
    .filter(isRadixSpecifier);
}

export function baseUiImportsIn(source) {
  return parseAdHoc(source)
    .map(({ specifier }) => specifier)
    .filter(isBaseUiSpecifier);
}

/** Find forbidden raw JSX elements in a source string using the same TS parser as the gate. */
export function rawElementsIn(source) {
  return withAdHocSourceFile(source, "tsx", rawElementsInSourceFile);
}

/**
 * Parse `KNOWN-RADIX.md`'s tracking table into `{ file, pkg, reason }` rows.
 *
 * Locates the first contiguous block of `|`-delimited lines, requires its header cells to
 * be exactly `File`, `Package`, `Reason` (in that order) and its second line to be a GFM
 * separator row, then reads every following `|`-delimited line as a data row until the
 * block ends. Throws — rather than returning a partial result — when no such table is
 * found, the header does not match, or a data row does not have exactly three cells.
 *
 * @param {string} source the raw contents of KNOWN-RADIX.md
 * @returns {{ file: string, pkg: string, reason: string }[]}
 */
export function parseKnownRadixTable(source) {
  const lines = source.split("\n");
  const tableLines = lines
    .map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.startsWith("|") && line.endsWith("|"));

  if (tableLines.length < 2) {
    throw new Error(
      `${KNOWN_RADIX_RELATIVE_PATH} contains no GFM table (a header row, a separator row, ` +
        "and zero or more data rows, every line starting and ending with `|`). This gate " +
        "parses that table to know which files may import Radix — a file it cannot find is " +
        "not a table with nothing in it.",
    );
  }

  const cellsOf = (line) =>
    line
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());

  const header = cellsOf(tableLines[0].line);
  if (
    header.length !== EXPECTED_HEADER_CELLS.length ||
    !header.every((cell, i) => cell === EXPECTED_HEADER_CELLS[i])
  ) {
    throw new Error(
      `${KNOWN_RADIX_RELATIVE_PATH}'s table header is \`| ${header.join(" | ")} |\`, not the ` +
        `fixed \`| ${EXPECTED_HEADER_CELLS.join(" | ")} |\` this gate parses. The column set ` +
        "is fixed on purpose (this gate matches by position) — rename it back, or update " +
        "this script's EXPECTED_HEADER_CELLS in the same change as a deliberate schema change.",
    );
  }

  const separator = cellsOf(tableLines[1].line);
  if (
    separator.length !== EXPECTED_HEADER_CELLS.length ||
    !separator.every((cell) => /^:?-+:?$/.test(cell))
  ) {
    throw new Error(
      `${KNOWN_RADIX_RELATIVE_PATH}'s second table line is not a GFM separator row ` +
        "(`| --- | --- | --- |`). A table this cannot recognize as well-formed is not a " +
        "table with nothing in it.",
    );
  }

  const rows = [];
  for (const { line, index } of tableLines.slice(2)) {
    const cells = cellsOf(line);
    if (cells.length !== EXPECTED_HEADER_CELLS.length) {
      throw new Error(
        `${KNOWN_RADIX_RELATIVE_PATH}:${index + 1} has ${cells.length} cell(s), not the ` +
          `${EXPECTED_HEADER_CELLS.length} the fixed column set requires: \`${line}\`.`,
      );
    }
    const [file, pkg, reason] = cells;
    if (file === "" || pkg === "") {
      throw new Error(
        `${KNOWN_RADIX_RELATIVE_PATH}:${index + 1} has an empty File or Package cell: ` +
          `\`${line}\`. Every row must name an exact file and an exact package.`,
      );
    }
    rows.push({ file, pkg, reason });
  }

  return rows;
}

async function main() {
  const failures = [];
  const arguments_ = process.argv.slice(2);
  const checkRawElements = arguments_.includes("--raw-elements");
  if (arguments_.includes("--layout")) {
    const layoutOptions = parseLayoutArguments(arguments_);
    if (checkRawElements || layoutOptions.unknown.length > 0) {
      finish({
        name: "check:ui:layout",
        failures: [
          violation(
            "check:ui:layout",
            `unknown or incompatible argument(s): ${[...(checkRawElements ? ["--raw-elements"] : []), ...layoutOptions.unknown].join(", ")}. Supported: --layout, --layout-baseline <path>, --write-layout-baseline.`,
          ),
        ],
      });
      return;
    }
    await runLayoutCheck(layoutOptions);
    return;
  }
  const unknownArguments = arguments_.filter(
    (argument) => argument !== "--raw-elements",
  );
  if (unknownArguments.length > 0) {
    finish({
      name: NAME,
      failures: [
        violation(
          "check:ui",
          `unknown argument(s): ${unknownArguments.join(", ")}. Supported: --raw-elements.`,
        ),
      ],
    });
    return;
  }
  const knownRadixPath = path.join(repoRoot, KNOWN_RADIX_RELATIVE_PATH);
  const legacyUiDirectory = path.join(repoRoot, "apps/web/src/components/ui");

  try {
    const entries = await readdir(legacyUiDirectory);
    if (entries.length > 0) {
      failures.push(
        violation(
          "apps/web/src/components/ui",
          `must be empty after extraction; found ${entries.length} entr${entries.length === 1 ? "y" : "ies"}. Move app compositions to apps/web and shared primitives to packages/ui.`,
        ),
      );
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      failures.push(
        violation(
          "apps/web/src/components/ui",
          `could not inspect the legacy directory (${error.code ?? error.message}).`,
        ),
      );
    }
  }

  let knownSource;
  try {
    knownSource = await readText(knownRadixPath);
  } catch (error) {
    finish({
      name: NAME,
      failures: [
        violation(
          KNOWN_RADIX_RELATIVE_PATH,
          `could not be read (${error.code ?? error.message}). This gate has nothing to ` +
            "check Radix imports against without it.",
        ),
      ],
    });
    return;
  }

  let knownRows;
  try {
    knownRows = parseKnownRadixTable(knownSource);
  } catch (error) {
    finish({
      name: NAME,
      failures: [violation(KNOWN_RADIX_RELATIVE_PATH, error.message)],
    });
    return;
  }

  // "file\npkg" -> row, for stale-entry detection. A newline is safe as a
  // composite-key separator here (neither a relative file path nor an npm
  // package name can contain one), unlike a null byte, which is technically
  // just as unambiguous but makes the whole file read as binary to
  // `git diff`/`file` and any future diff on this file unreviewable.
  const known = new Map();
  for (const row of knownRows) {
    known.set(`${row.file}\n${row.pkg}`, row);
  }
  const matchedKnownKeys = new Set();

  const files = await walk(repoRoot, isCode);

  // One parser process for the whole repo scan (batched — see moduleSpecifiersIn's and
  // parseAdHoc's comments for why this is not per-file), opening every candidate file at
  // once. Real AST parsing means neither of the two special-cased exclusions this loop
  // used to need (for this file's own header prose, and for check-ui.test.mjs's fixture
  // strings) is necessary any more: a fixture like `'import { Slot } from "@radix-ui/..."'`
  // in a test file is one JS string literal to a real parser, not an ImportDeclaration —
  // there is no import syntax for it to be mistaken for, so both files are scanned like
  // any other and simply find nothing (they contain zero real Radix imports).
  const api = new API({ cwd: repoRoot });
  try {
    const snapshot = api.updateSnapshot({ openFiles: files });
    try {
      for (const absolute of files) {
        const relative = rel(absolute);
        const project = snapshot.getDefaultProjectForFile(absolute);
        const sourceFile = project?.program.getSourceFile(absolute);
        const diagnostics = sourceFile
          ? project.program.getSyntacticDiagnostics(absolute)
          : [];
        if (!sourceFile || diagnostics.length > 0) {
          failures.push(
            violation(
              relative,
              "could not be parsed" +
                (diagnostics.length > 0
                  ? ` (${diagnostics.map((d) => d.text).join("; ")})`
                  : "") +
                "; whether it imports an unlisted Radix package cannot be proven.",
            ),
          );
          continue;
        }

        for (const { specifier, line } of moduleSpecifiersIn(sourceFile)) {
          if (isBaseUiBoundaryViolation(relative, specifier)) {
            failures.push(
              violation(
                relative,
                `line ${line} imports \`${specifier}\` outside packages/ui. Feature code must import the shared primitive through \`@taskdesk/ui\`.`,
              ),
            );
          }
          if (!isRadixSpecifier(specifier)) continue;
          const key = `${relative}\n${specifier}`;
          if (known.has(key)) {
            matchedKnownKeys.add(key);
            continue;
          }
          failures.push(
            violation(
              relative,
              `line ${line} imports \`${specifier}\`, which is not listed in ` +
                `${KNOWN_RADIX_RELATIVE_PATH}. Either replace it with a Base UI equivalent ` +
                "or a small local implementation the way #9 did for `Slot` " +
                "(apps/web/src/lib/slot.tsx), or add a row to " +
                `${KNOWN_RADIX_RELATIVE_PATH} naming exactly this file, this package, and why.`,
            ),
          );
        }

        if (
          checkRawElements &&
          relative.startsWith("apps/web/") &&
          /\.(tsx|jsx)$/.test(relative)
        ) {
          for (const { tag, line } of rawElementsInSourceFile(sourceFile)) {
            failures.push(
              violation(
                relative,
                tag === "SelectValue"
                  ? `line ${line} uses bare <SelectValue /> without children or <Select items={...}>, which renders raw option values. Pass formatted label children to <SelectValue> or an items map to <Select>.`
                  : tag.endsWith(" title")
                    ? `line ${line} gives <${tag.slice(0, -6)}> a native title tooltip. Wrap it in ActionTooltip (apps/web/src/components/common/action-tooltip.tsx) and give icon-only controls an aria-label.`
                    : `line ${line} uses raw <${tag}>. Use the shared @taskdesk/ui primitive (DateField, Checkbox, RadioGroup for picker inputs); an exceptional native element needs an immediately preceding // ui-exempt: <reason> comment.`,
              ),
            );
          }
        }
      }
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }

  for (const [key, row] of known) {
    if (matchedKnownKeys.has(key)) continue;
    failures.push(
      violation(
        KNOWN_RADIX_RELATIVE_PATH,
        `lists \`${row.file}\` importing \`${row.pkg}\`, but that file no longer imports ` +
          "that package (or no longer exists). Remove the stale row — the table is meant " +
          "to stay at its true minimum.",
      ),
    );
  }

  finish({
    name: NAME,
    failures,
    ok:
      `legacy UI directory empty; 0 unlisted Radix import(s), 0 Base UI import(s) outside packages/ui, ${knownRows.length} tracked row(s), all current` +
      (checkRawElements ? ", 0 raw JSX elements." : "."),
  });
}

// Only run when invoked directly — never as a side effect of a test file importing
// `radixImportsIn` / `parseKnownRadixTable` for unit testing against fixture strings.
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  await main();
}
