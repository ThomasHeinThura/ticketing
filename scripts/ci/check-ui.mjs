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
 * this repo — parse with `typescript/ast` via `typescript/sync`'s `API`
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
import * as ts from "typescript/ast";
import { API } from "typescript/sync";
import { agentShellFrameForPathname } from "../../apps/web/src/lib/agent-shell-routes.ts";
import {
  createRepoSnapshot,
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

const LAYOUT_RULES = ["L1", "L2", "L3", "L4", "L5", "L6"];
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
  if (appSource && hasUnhandledEmptyQuery(sourceFile)) {
    violations.push(
      layoutViolation(
        "L5",
        sourceFile,
        sourceFile.statements[0] ?? sourceFile,
        "query data falls back to an empty list and renders an empty state without checking the query error state.",
      ),
    );
  }
  return violations;
}

/**
 * L5 static check: flags direct React Query destructurings that fall back to an empty list and
 * can render an empty state on initial query failure (`isError = true`, `isLoading = false`,
 * `isRefetchError = false`, `data = undefined` without a default, derived lists empty).
 *
 * Scope and accepted static-analysis limits: evaluates local non-reassigned aliases,
 * conditional/logical/nullish (`??`) expressions, and `if`/`return` control flow over bounded
 * leaf atoms (`MAX_ATOMS = 12`, `MAX_SPLITS = 1024`). Arbitrary runtime indirection (helper
 * renderers, `switch`, dynamic container indexing, or cross-component props) is out of scope.
 */
function hasUnhandledEmptyQuery(sourceFile) {
  const isFunctionLike = (node) =>
    [
      ts.SyntaxKind.FunctionDeclaration,
      ts.SyntaxKind.FunctionExpression,
      ts.SyntaxKind.ArrowFunction,
      ts.SyntaxKind.MethodDeclaration,
      ts.SyntaxKind.Constructor,
      ts.SyntaxKind.GetAccessor,
      ts.SyntaxKind.SetAccessor,
    ].includes(node.kind);
  const queryImports = new Set();
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    )
      continue;
    const specifier = statement.moduleSpecifier.text;
    if (
      !specifier.includes("/hooks/queries/") &&
      specifier !== "@tanstack/react-query"
    )
      continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name) queryImports.add(clause.name.text);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings))
      for (const element of clause.namedBindings.elements)
        queryImports.add(element.name.text);
  }
  const owningScope = (node) => {
    for (let current = node.parent; current; current = current.parent) {
      if (isFunctionLike(current)) return current;
    }
    return sourceFile;
  };
  const isDeclarationName = (node) =>
    (ts.isVariableDeclaration(node.parent) && node.parent.name === node) ||
    (node.parent.kind === ts.SyntaxKind.Parameter &&
      node.parent.name === node) ||
    (node.parent.kind === ts.SyntaxKind.BindingElement &&
      node.parent.name === node) ||
    ([
      ts.SyntaxKind.FunctionDeclaration,
      ts.SyntaxKind.ClassDeclaration,
    ].includes(node.parent.kind) &&
      node.parent.name === node);
  const scopeBindsName = (scopeNode, name) => {
    let found = false;
    const find = (node, root = false) => {
      if (!root && (ts.isBlock(node) || isFunctionLike(node))) return;
      if (
        ts.isIdentifier(node) &&
        node.text === name &&
        isDeclarationName(node)
      ) {
        found = true;
        return;
      }
      node.forEachChild((child) => {
        if (!found) find(child);
      });
    };
    find(scopeNode, true);
    return found;
  };
  const isShadowed = (reference, scope, name) => {
    for (
      let parent = reference.parent;
      parent && parent !== scope;
      parent = parent.parent
    ) {
      if (
        (ts.isBlock(parent) || ts.isCatchClause(parent)) &&
        parent !== scope.body &&
        scopeBindsName(parent, name)
      )
        return true;
    }
    return false;
  };
  const isErrorUiElement = (node) => {
    const tag = node.tagName.getText(sourceFile);
    return (
      /(?:^Alert(?:[A-Z]|$)|Error|NoAccess|Retry|Fallback)/u.test(tag) ||
      node.attributes.properties.some(
        (prop) =>
          ts.isJsxAttribute(prop) &&
          prop.name.getText(sourceFile) === "role" &&
          prop.initializer &&
          /["']alert["']/u.test(prop.initializer.getText(sourceFile)),
      )
    );
  };
  const unwrapParens = (expr) => {
    let current = expr;
    while (current && ts.isParenthesizedExpression(current))
      current = current.expression;
    return current;
  };
  const errorHandledInRenderPath = (
    {
      errorBindings,
      falseBindings = new Set(),
      dataName,
      dataFallback = false,
      listNames = new Set(),
      countNames = new Set(),
    },
    scope,
    excluded,
  ) => {
    if (errorBindings.length === 0) return false;
    const errorNames = new Set();
    const statusNames = new Set();
    for (const binding of errorBindings) {
      if (binding.property === "status") statusNames.add(binding.local);
      else errorNames.add(binding.local);
    }
    const reassignedNames = new Set();
    const assignmentOps = new Set([
      ts.SyntaxKind.EqualsToken,
      ts.SyntaxKind.PlusEqualsToken,
      ts.SyntaxKind.MinusEqualsToken,
      ts.SyntaxKind.AsteriskEqualsToken,
      ts.SyntaxKind.AsteriskAsteriskEqualsToken,
      ts.SyntaxKind.SlashEqualsToken,
      ts.SyntaxKind.PercentEqualsToken,
      ts.SyntaxKind.LessThanLessThanEqualsToken,
      ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
      ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
      ts.SyntaxKind.AmpersandEqualsToken,
      ts.SyntaxKind.BarEqualsToken,
      ts.SyntaxKind.CaretEqualsToken,
      ts.SyntaxKind.BarBarEqualsToken,
      ts.SyntaxKind.AmpersandAmpersandEqualsToken,
      ts.SyntaxKind.QuestionQuestionEqualsToken,
    ]);
    const declsByName = new Map();
    const duplicateDeclNames = new Set();
    const collectScope = (node) => {
      if (node !== scope && isFunctionLike(node)) return;
      if (
        ts.isBinaryExpression(node) &&
        assignmentOps.has(node.operatorToken.kind)
      ) {
        const left = unwrapParens(node.left);
        if (left && ts.isIdentifier(left)) reassignedNames.add(left.text);
      }
      if (
        (ts.isPrefixUnaryExpression(node) ||
          ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        const operand = unwrapParens(node.operand);
        if (operand && ts.isIdentifier(operand))
          reassignedNames.add(operand.text);
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        node !== excluded
      ) {
        const name = node.name.text;
        if (declsByName.has(name)) duplicateDeclNames.add(name);
        else declsByName.set(name, node);
      }
      node.forEachChild(collectScope);
    };
    collectScope(scope);
    for (const name of duplicateDeclNames) declsByName.delete(name);
    for (const name of reassignedNames) declsByName.delete(name);

    const isUnshadowedIdent = (node, predicate) =>
      Boolean(
        node &&
          ts.isIdentifier(node) &&
          !isDeclarationName(node) &&
          !isShadowed(node, scope, node.text) &&
          predicate(node.text),
      );
    const canonicalExpr = (rawExpr) => {
      const node = unwrapParens(rawExpr);
      if (!node) return "";
      if (ts.isIdentifier(node)) return node.text;
      if (
        ts.isPrefixUnaryExpression(node) &&
        node.operator === ts.SyntaxKind.ExclamationToken
      )
        return `!(${canonicalExpr(node.operand)})`;
      if (ts.isBinaryExpression(node))
        return `(${canonicalExpr(node.left)} ${ts.tokenToString(node.operatorToken.kind)} ${canonicalExpr(node.right)})`;
      if (ts.isPropertyAccessExpression(node))
        return `${canonicalExpr(node.expression)}${node.questionDotToken ? "?." : "."}${node.name.text}`;
      if (ts.isElementAccessExpression(node))
        return `${canonicalExpr(node.expression)}${node.questionDotToken ? "?.[" : "["}${canonicalExpr(node.argumentExpression)}]`;
      if (ts.isCallExpression(node))
        return `${canonicalExpr(node.expression)}(${node.arguments.map(canonicalExpr).join(",")})`;
      return node.getText(sourceFile).replace(/\s+/gu, " ").trim();
    };
    const alwaysReturns = (stmt) => {
      if (!stmt || isFunctionLike(stmt)) return false;
      if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
      if (ts.isBlock(stmt))
        return stmt.statements.some((inner) => alwaysReturns(inner));
      if (ts.isIfStatement(stmt) && stmt.elseStatement)
        return (
          alwaysReturns(stmt.thenStatement) && alwaysReturns(stmt.elseStatement)
        );
      return false;
    };
    const isEmptyListExpr = (rawNode) => {
      const node = unwrapParens(rawNode);
      if (!node) return false;
      if (isUnshadowedIdent(node, (n) => listNames.has(n))) return true;
      if (isEmptyArray(node)) return true;
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
        hasEmptyFallback(node, [dataName])
      )
        return true;
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ["filter", "map", "slice", "concat", "flatMap"].includes(
          node.expression.name.text,
        )
      )
        return isEmptyListExpr(node.expression.expression);
      return false;
    };
    const isZeroLengthExpr = (rawNode) => {
      const node = unwrapParens(rawNode);
      if (!node) return false;
      if (isUnshadowedIdent(node, (n) => countNames.has(n))) {
        const decl = declsByName.get(node.text);
        if (decl) {
          const init = unwrapParens(decl.initializer);
          if (
            init &&
            (ts.isBinaryExpression(init) ||
              ts.isPrefixUnaryExpression(init) ||
              ts.isConditionalExpression(init))
          )
            return false;
        }
        return true;
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === "length" &&
        isEmptyListExpr(node.expression)
      )
        return true;
      return false;
    };
    const isOptionalUndefinedChain = (rawNode) => {
      const node = unwrapParens(rawNode);
      if (!node || !ts.isPropertyAccessExpression(node)) return false;
      if (node.questionDotToken) return isUndefinedDataExpr(node.expression);
      return isOptionalUndefinedChain(node.expression);
    };
    const isUndefinedDataExpr = (rawNode) => {
      if (dataFallback || !dataName) return false;
      const node = unwrapParens(rawNode);
      if (!node) return false;
      if (isUnshadowedIdent(node, (n) => n === dataName)) return true;
      return isOptionalUndefinedChain(node);
    };
    const numericLiteralValue = (rawNode) => {
      const node = unwrapParens(rawNode);
      if (!node) return null;
      if (ts.isNumericLiteral(node)) return Number(node.text);
      if (
        ts.isPrefixUnaryExpression(node) &&
        (node.operator === ts.SyntaxKind.MinusToken ||
          node.operator === ts.SyntaxKind.PlusToken)
      ) {
        const inner = unwrapParens(node.operand);
        if (inner && ts.isNumericLiteral(inner))
          return node.operator === ts.SyntaxKind.MinusToken
            ? -Number(inner.text)
            : Number(inner.text);
      }
      return null;
    };
    const compareNumeric = (leftNum, op, rightNum) => {
      if (
        op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        op === ts.SyntaxKind.EqualsEqualsToken
      )
        return leftNum === rightNum;
      if (
        op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        op === ts.SyntaxKind.ExclamationEqualsToken
      )
        return leftNum !== rightNum;
      if (op === ts.SyntaxKind.LessThanToken) return leftNum < rightNum;
      if (op === ts.SyntaxKind.LessThanEqualsToken) return leftNum <= rightNum;
      if (op === ts.SyntaxKind.GreaterThanToken) return leftNum > rightNum;
      if (op === ts.SyntaxKind.GreaterThanEqualsToken)
        return leftNum >= rightNum;
      return null;
    };
    const isNullOrUndefinedKind = (rawNode) => {
      const node = unwrapParens(rawNode);
      if (!node) return null;
      if (node.kind === ts.SyntaxKind.NullKeyword) return "null";
      if (isUnshadowedIdent(node, (n) => n === "undefined")) return "undefined";
      return null;
    };

    const isHookCall = (node) =>
      Boolean(
        node &&
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          /^use[A-Z]/u.test(node.expression.text),
      );
    const MAX_ATOMS = 12;
    const isStringLit = (node) =>
      Boolean(
        node &&
          (ts.isStringLiteral(node) ||
            ts.isNoSubstitutionTemplateLiteral(node)),
      );
    const MAX_SPLITS = 1024;
    const splitAtom = (atom, assignment, budget, retryFn) => {
      if (assignment.size >= MAX_ATOMS || budget.splits >= MAX_SPLITS) {
        const next = new Map(assignment);
        next.set(atom, false);
        return retryFn(next);
      }
      budget.splits += 1;
      const falseMap = new Map(assignment);
      falseMap.set(atom, false);
      const falseRes = retryFn(falseMap);
      if (!falseRes.ok) return falseRes;
      const trueMap = new Map(assignment);
      trueMap.set(atom, true);
      const trueRes = retryFn(trueMap);
      if (!trueRes.ok) return trueRes;
      return { ok: true, sawError: falseRes.sawError || trueRes.sawError };
    };
    const flipEmptyGuard = (guard) =>
      guard === "true" ? "false" : guard === "false" ? "true" : null;
    const negateConcrete = (res) => ({
      kind: "value",
      value: !res.value,
      gatedTrue: res.gatedFalse,
      gatedFalse: res.gatedTrue,
      emptyGuard: flipEmptyGuard(res.emptyGuard ?? null),
    });
    const evalConcrete = (rawExpr, assignment, seenVars = new Set()) => {
      const expr = unwrapParens(rawExpr);
      if (!expr)
        return {
          kind: "value",
          value: false,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (isUnshadowedIdent(expr, (n) => errorNames.has(n)))
        return {
          kind: "value",
          value: true,
          gatedTrue: true,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (isUnshadowedIdent(expr, (n) => falseBindings.has(n)))
        return {
          kind: "value",
          value: false,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (expr.kind === ts.SyntaxKind.TrueKeyword)
        return {
          kind: "value",
          value: true,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (
        expr.kind === ts.SyntaxKind.FalseKeyword ||
        expr.kind === ts.SyntaxKind.NullKeyword ||
        isUnshadowedIdent(expr, (n) => n === "undefined")
      )
        return {
          kind: "value",
          value: false,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (
        ts.isJsxElement(expr) ||
        ts.isJsxSelfClosingElement(expr) ||
        ts.isJsxFragment(expr)
      )
        return {
          kind: "value",
          value: true,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (ts.isNumericLiteral(expr))
        return {
          kind: "value",
          value: Number(expr.text) !== 0,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (isStringLit(expr))
        return {
          kind: "value",
          value: expr.text.length > 0,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (isZeroLengthExpr(expr))
        return {
          kind: "value",
          value: false,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: "false",
        };
      if (isUndefinedDataExpr(expr))
        return {
          kind: "value",
          value: false,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (isEmptyListExpr(expr))
        return {
          kind: "value",
          value: true,
          gatedTrue: false,
          gatedFalse: false,
          emptyGuard: null,
        };
      if (
        isUnshadowedIdent(expr, (n) => declsByName.has(n)) &&
        !seenVars.has(expr.text)
      ) {
        const init = unwrapParens(declsByName.get(expr.text).initializer);
        if (init && !isHookCall(init)) {
          const nextSeen = new Set(seenVars);
          nextSeen.add(expr.text);
          return evalConcrete(init, assignment, nextSeen);
        }
      }
      if (
        ts.isPrefixUnaryExpression(expr) &&
        expr.operator === ts.SyntaxKind.ExclamationToken
      ) {
        const inner = evalConcrete(expr.operand, assignment, seenVars);
        if (inner.kind === "need_atom") return inner;
        return negateConcrete(inner);
      }
      if (ts.isConditionalExpression(expr)) {
        const c = evalConcrete(expr.condition, assignment, seenVars);
        if (c.kind === "need_atom") return c;
        const branch = evalConcrete(
          c.value ? expr.whenTrue : expr.whenFalse,
          assignment,
          seenVars,
        );
        if (branch.kind === "need_atom") return branch;
        const cGate = c.value ? c.gatedTrue : c.gatedFalse;
        return {
          kind: "value",
          value: branch.value,
          gatedTrue: branch.value ? branch.gatedTrue || cGate : false,
          gatedFalse: !branch.value ? branch.gatedFalse || cGate : false,
          emptyGuard: branch.emptyGuard ?? null,
        };
      }
      let atomGated = false;
      if (ts.isCallExpression(expr)) {
        if (
          ts.isIdentifier(expr.expression) &&
          expr.expression.text === "Boolean" &&
          expr.arguments.length === 1
        )
          return evalConcrete(expr.arguments[0], assignment, seenVars);
        atomGated = expr.arguments.some((arg) => {
          const unwrapped = unwrapParens(arg);
          if (
            !unwrapped ||
            isFunctionLike(unwrapped) ||
            ts.isObjectLiteralExpression(unwrapped)
          )
            return false;
          const res = evalConcrete(unwrapped, assignment, seenVars);
          return res.kind === "value" && res.value && res.gatedTrue;
        });
      }
      if (ts.isBinaryExpression(expr)) {
        const op = expr.operatorToken.kind;
        if (
          op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          op === ts.SyntaxKind.EqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          op === ts.SyntaxKind.ExclamationEqualsToken
        ) {
          const left = unwrapParens(expr.left);
          const right = unwrapParens(expr.right);
          const isEq =
            op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            op === ts.SyntaxKind.EqualsEqualsToken;
          const statusLiteral =
            isUnshadowedIdent(left, (n) => statusNames.has(n)) &&
            isStringLit(right)
              ? right.text
              : isUnshadowedIdent(right, (n) => statusNames.has(n)) &&
                  isStringLit(left)
                ? left.text
                : null;
          if (statusLiteral === "error")
            return isEq
              ? {
                  kind: "value",
                  value: true,
                  gatedTrue: true,
                  gatedFalse: false,
                  emptyGuard: null,
                }
              : {
                  kind: "value",
                  value: false,
                  gatedTrue: false,
                  gatedFalse: true,
                  emptyGuard: null,
                };
          if (statusLiteral === "pending" || statusLiteral === "success")
            return {
              kind: "value",
              value: !isEq,
              gatedTrue: false,
              gatedFalse: false,
              emptyGuard: null,
            };
          const boolLit =
            left?.kind === ts.SyntaxKind.TrueKeyword
              ? { boolVal: true, other: right }
              : left?.kind === ts.SyntaxKind.FalseKeyword
                ? { boolVal: false, other: right }
                : right?.kind === ts.SyntaxKind.TrueKeyword
                  ? { boolVal: true, other: left }
                  : right?.kind === ts.SyntaxKind.FalseKeyword
                    ? { boolVal: false, other: left }
                    : null;
          if (boolLit) {
            const inner = evalConcrete(boolLit.other, assignment, seenVars);
            if (inner.kind === "need_atom") return inner;
            const shouldNegate =
              (isEq && !boolLit.boolVal) || (!isEq && boolLit.boolVal);
            return shouldNegate ? negateConcrete(inner) : inner;
          }
          const leftNullish = isNullOrUndefinedKind(left);
          const rightNullish = isNullOrUndefinedKind(right);
          if (
            (isUndefinedDataExpr(left) && rightNullish) ||
            (isUndefinedDataExpr(right) && leftNullish)
          ) {
            const kind = rightNullish ?? leftNullish;
            const strict =
              op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
              op === ts.SyntaxKind.ExclamationEqualsEqualsToken;
            const value = kind === "undefined" ? isEq : strict ? !isEq : isEq;
            return {
              kind: "value",
              value,
              gatedTrue: false,
              gatedFalse: false,
              emptyGuard: null,
            };
          }
        }
        if (
          [
            ts.SyntaxKind.EqualsEqualsEqualsToken,
            ts.SyntaxKind.EqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsEqualsToken,
            ts.SyntaxKind.ExclamationEqualsToken,
            ts.SyntaxKind.LessThanToken,
            ts.SyntaxKind.LessThanEqualsToken,
            ts.SyntaxKind.GreaterThanToken,
            ts.SyntaxKind.GreaterThanEqualsToken,
          ].includes(op)
        ) {
          const leftNum = numericLiteralValue(expr.left);
          const rightNum = numericLiteralValue(expr.right);
          if (isZeroLengthExpr(expr.left) && rightNum !== null) {
            const cmp = compareNumeric(0, op, rightNum);
            if (cmp !== null)
              return {
                kind: "value",
                value: cmp,
                gatedTrue: false,
                gatedFalse: false,
                emptyGuard: cmp ? "true" : "false",
              };
          }
          if (leftNum !== null && isZeroLengthExpr(expr.right)) {
            const cmp = compareNumeric(leftNum, op, 0);
            if (cmp !== null)
              return {
                kind: "value",
                value: cmp,
                gatedTrue: false,
                gatedFalse: false,
                emptyGuard: cmp ? "true" : "false",
              };
          }
        }
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
          const l = evalConcrete(expr.left, assignment, seenVars);
          if (l.kind === "need_atom") return l;
          if (!l.value)
            return {
              kind: "value",
              value: false,
              gatedTrue: false,
              gatedFalse: l.gatedFalse,
              emptyGuard: l.emptyGuard === "false" ? "false" : null,
            };
          const r = evalConcrete(expr.right, assignment, seenVars);
          if (r.kind === "need_atom") return r;
          if (!r.value)
            return {
              kind: "value",
              value: false,
              gatedTrue: false,
              gatedFalse: r.gatedFalse,
              emptyGuard: r.emptyGuard === "false" ? "false" : null,
            };
          return {
            kind: "value",
            value: true,
            gatedTrue: l.gatedTrue || r.gatedTrue,
            gatedFalse: false,
            emptyGuard:
              l.emptyGuard === "true" || r.emptyGuard === "true"
                ? "true"
                : null,
          };
        }
        if (op === ts.SyntaxKind.BarBarToken) {
          const l = evalConcrete(expr.left, assignment, seenVars);
          if (l.kind === "need_atom") return l;
          if (l.value)
            return {
              kind: "value",
              value: true,
              gatedTrue: l.gatedTrue,
              gatedFalse: false,
              emptyGuard: l.emptyGuard === "true" ? "true" : null,
            };
          const r = evalConcrete(expr.right, assignment, seenVars);
          if (r.kind === "need_atom") return r;
          if (r.value)
            return {
              kind: "value",
              value: true,
              gatedTrue: r.gatedTrue,
              gatedFalse: false,
              emptyGuard: r.emptyGuard === "true" ? "true" : null,
            };
          return {
            kind: "value",
            value: false,
            gatedTrue: false,
            gatedFalse: l.gatedFalse || r.gatedFalse,
            emptyGuard:
              l.emptyGuard === "false" || r.emptyGuard === "false"
                ? "false"
                : null,
          };
        }
        if (
          op === ts.SyntaxKind.QuestionQuestionToken &&
          isUndefinedDataExpr(expr.left)
        )
          return evalConcrete(expr.right, assignment, seenVars);
      }
      const atom = canonicalExpr(expr);
      if (!assignment.has(atom)) return { kind: "need_atom", atom };
      const val = assignment.get(atom);
      return {
        kind: "value",
        value: val,
        gatedTrue: val ? atomGated : false,
        gatedFalse: false,
        emptyGuard: null,
      };
    };

    const isLoadingUiElement = (opening) => {
      const tag = opening.tagName.getText(sourceFile);
      return (
        /^(?:LoadingStatus|Skeleton|Spinner|Loader\d*)$/u.test(tag) ||
        opening.attributes.properties.some(
          (prop) =>
            ts.isJsxAttribute(prop) &&
            prop.name.getText(sourceFile) === "role" &&
            prop.initializer &&
            /["']status["']/u.test(prop.initializer.getText(sourceFile)),
        )
      );
    };
    const isEmptyStateElementTag = (opening) =>
      /^(?:Empty|EmptyState|Empty[A-Z])/u.test(
        opening.tagName.getText(sourceFile),
      );
    const isEmptyFallbackText = (text) =>
      /(?:common:empty\.(?!loading\b)|\.empty(?:Title|Description|Message)?$)/iu.test(
        text,
      );
    const hasEmptyFallbackAttribute = (opening) =>
      opening.attributes.properties.some((prop) => {
        const jsxExpr = ts.isJsxAttribute(prop)
          ? prop.initializer && ts.isJsxExpression(prop.initializer)
            ? prop.initializer.expression
            : undefined
          : ts.isJsxSpreadAttribute(prop) && ts.isJsxExpression(prop.expression)
            ? prop.expression.expression
            : undefined;
        if (jsxExpr && hasEmptyFallback(jsxExpr, [dataName])) return true;
        if (
          (ts.isJsxAttribute(prop) || ts.isJsxSpreadAttribute(prop)) &&
          dataName &&
          prop.getText(sourceFile).includes(dataName) &&
          /\?\?\s*\[\s*\]/u.test(prop.getText(sourceFile))
        )
          return true;
        return false;
      });
    const isInspectableCallArg = (arg) =>
      Boolean(
        arg &&
          (isStringLit(arg) ||
            ts.isJsxElement(arg) ||
            ts.isJsxSelfClosingElement(arg) ||
            ts.isJsxFragment(arg) ||
            ts.isCallExpression(arg)),
      );

    const evalExprConcrete = (
      rawExpr,
      seenVars,
      gatedByError,
      inEmptyBranch,
      assignment,
    ) => {
      const expr = unwrapParens(rawExpr);
      if (!expr)
        return {
          kind: "result",
          rendersError: false,
          rendersEmptyFallback: false,
          nullish: "nullish",
        };
      if (isFunctionLike(expr))
        return {
          kind: "result",
          rendersError: false,
          rendersEmptyFallback: false,
          nullish: "non-nullish",
        };
      if (
        expr.kind === ts.SyntaxKind.NullKeyword ||
        isUnshadowedIdent(expr, (n) => n === "undefined") ||
        isUndefinedDataExpr(expr)
      )
        return {
          kind: "result",
          rendersError: false,
          rendersEmptyFallback: false,
          nullish: "nullish",
        };
      if (
        expr.kind === ts.SyntaxKind.TrueKeyword ||
        expr.kind === ts.SyntaxKind.FalseKeyword ||
        ts.isNumericLiteral(expr)
      )
        return {
          kind: "result",
          rendersError: false,
          rendersEmptyFallback: false,
          nullish: "non-nullish",
        };
      if (isUnshadowedIdent(expr, (n) => declsByName.has(n))) {
        const decl = declsByName.get(expr.text);
        if (!decl || seenVars.has(expr.text))
          return {
            kind: "result",
            rendersError: false,
            rendersEmptyFallback: false,
            nullish: "unknown",
          };
        const nextSeen = new Set(seenVars);
        nextSeen.add(expr.text);
        return evalExprConcrete(
          decl.initializer,
          nextSeen,
          gatedByError,
          inEmptyBranch,
          assignment,
        );
      }
      if (ts.isConditionalExpression(expr)) {
        const c = evalConcrete(expr.condition, assignment);
        if (c.kind === "need_atom") return c;
        const childInEmpty =
          inEmptyBranch ||
          (c.value ? c.emptyGuard === "true" : c.emptyGuard === "false");
        return evalExprConcrete(
          c.value ? expr.whenTrue : expr.whenFalse,
          seenVars,
          gatedByError || (c.value ? c.gatedTrue : c.gatedFalse),
          childInEmpty,
          assignment,
        );
      }
      if (ts.isBinaryExpression(expr)) {
        const op = expr.operatorToken.kind;
        if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
          const l = evalConcrete(expr.left, assignment);
          if (l.kind === "need_atom") return l;
          if (!l.value) {
            const leftNode = unwrapParens(expr.left);
            const leftNullish =
              leftNode?.kind === ts.SyntaxKind.NullKeyword ||
              isUnshadowedIdent(leftNode, (n) => n === "undefined") ||
              isUndefinedDataExpr(expr.left);
            return {
              kind: "result",
              rendersError: false,
              rendersEmptyFallback: false,
              nullish: leftNullish ? "nullish" : "non-nullish",
            };
          }
          return evalExprConcrete(
            expr.right,
            seenVars,
            gatedByError || l.gatedTrue,
            inEmptyBranch || l.emptyGuard === "true",
            assignment,
          );
        }
        if (op === ts.SyntaxKind.BarBarToken) {
          const l = evalConcrete(expr.left, assignment);
          if (l.kind === "need_atom") return l;
          if (l.value) {
            const leftRes = evalExprConcrete(
              expr.left,
              seenVars,
              gatedByError,
              inEmptyBranch,
              assignment,
            );
            return leftRes.kind === "need_atom"
              ? leftRes
              : { ...leftRes, nullish: "non-nullish" };
          }
          return evalExprConcrete(
            expr.right,
            seenVars,
            gatedByError || l.gatedFalse,
            inEmptyBranch || l.emptyGuard === "false",
            assignment,
          );
        }
        if (op === ts.SyntaxKind.QuestionQuestionToken) {
          if (isUndefinedDataExpr(expr.left))
            return evalExprConcrete(
              expr.right,
              seenVars,
              gatedByError,
              inEmptyBranch,
              assignment,
            );
          const leftRes = evalExprConcrete(
            expr.left,
            seenVars,
            gatedByError,
            inEmptyBranch,
            assignment,
          );
          if (leftRes.kind === "need_atom") return leftRes;
          if (leftRes.nullish === "non-nullish") return leftRes;
          if (leftRes.nullish === "nullish")
            return evalExprConcrete(
              expr.right,
              seenVars,
              gatedByError,
              inEmptyBranch,
              assignment,
            );
          if (leftRes.rendersError) return leftRes;
          const rightRes = evalExprConcrete(
            expr.right,
            seenVars,
            gatedByError,
            inEmptyBranch,
            assignment,
          );
          if (rightRes.kind === "need_atom") return rightRes;
          return {
            kind: "result",
            rendersError:
              !leftRes.rendersEmptyFallback && rightRes.rendersError,
            rendersEmptyFallback:
              leftRes.rendersEmptyFallback || rightRes.rendersEmptyFallback,
            nullish: rightRes.nullish,
          };
        }
      }
      if (ts.isJsxSelfClosingElement(expr)) {
        if (gatedByError && isErrorUiElement(expr))
          return {
            kind: "result",
            rendersError: true,
            rendersEmptyFallback: false,
            nullish: "non-nullish",
          };
        if (isLoadingUiElement(expr) && !hasEmptyFallbackAttribute(expr))
          return {
            kind: "result",
            rendersError: false,
            rendersEmptyFallback: false,
            nullish: "non-nullish",
          };
        return {
          kind: "result",
          rendersError: false,
          rendersEmptyFallback:
            inEmptyBranch ||
            isEmptyStateElementTag(expr) ||
            hasEmptyFallbackAttribute(expr),
          nullish: "non-nullish",
        };
      }
      if (ts.isJsxElement(expr)) {
        if (gatedByError && isErrorUiElement(expr.openingElement))
          return {
            kind: "result",
            rendersError: true,
            rendersEmptyFallback: false,
            nullish: "non-nullish",
          };
        if (
          isLoadingUiElement(expr.openingElement) &&
          !hasEmptyFallbackAttribute(expr.openingElement)
        )
          return {
            kind: "result",
            rendersError: false,
            rendersEmptyFallback: false,
            nullish: "non-nullish",
          };
        let anyEmpty =
          inEmptyBranch ||
          isEmptyStateElementTag(expr.openingElement) ||
          hasEmptyFallbackAttribute(expr.openingElement);
        for (const child of expr.children) {
          const res = evalExprConcrete(
            child,
            seenVars,
            gatedByError,
            inEmptyBranch,
            assignment,
          );
          if (res.kind === "need_atom") return res;
          if (res.rendersError)
            return {
              kind: "result",
              rendersError: true,
              rendersEmptyFallback: false,
              nullish: "non-nullish",
            };
          if (res.rendersEmptyFallback) anyEmpty = true;
        }
        return {
          kind: "result",
          rendersError: false,
          rendersEmptyFallback: anyEmpty,
          nullish: "non-nullish",
        };
      }
      if (ts.isJsxFragment(expr)) {
        let anyEmpty = inEmptyBranch;
        for (const child of expr.children) {
          const res = evalExprConcrete(
            child,
            seenVars,
            gatedByError,
            inEmptyBranch,
            assignment,
          );
          if (res.kind === "need_atom") return res;
          if (res.rendersError)
            return {
              kind: "result",
              rendersError: true,
              rendersEmptyFallback: false,
              nullish: "non-nullish",
            };
          if (res.rendersEmptyFallback) anyEmpty = true;
        }
        return {
          kind: "result",
          rendersError: false,
          rendersEmptyFallback: anyEmpty,
          nullish: "non-nullish",
        };
      }
      if (ts.isJsxExpression(expr))
        return expr.expression
          ? evalExprConcrete(
              expr.expression,
              seenVars,
              gatedByError,
              inEmptyBranch,
              assignment,
            )
          : {
              kind: "result",
              rendersError: false,
              rendersEmptyFallback: false,
              nullish: "nullish",
            };
      if (
        ts.isJsxText(expr) ||
        ts.isStringLiteral(expr) ||
        ts.isNoSubstitutionTemplateLiteral(expr)
      ) {
        const rendersError =
          gatedByError &&
          /(?:common:error|loadFailed|loadError|tryAgain|\bretry\b)/iu.test(
            expr.text,
          );
        return {
          kind: "result",
          rendersError,
          rendersEmptyFallback: !rendersError && isEmptyFallbackText(expr.text),
          nullish: "non-nullish",
        };
      }
      if (ts.isCallExpression(expr)) {
        let anyEmpty = false;
        for (const arg of expr.arguments) {
          if (!gatedByError && !isInspectableCallArg(unwrapParens(arg)))
            continue;
          const res = evalExprConcrete(
            arg,
            seenVars,
            gatedByError,
            inEmptyBranch,
            assignment,
          );
          if (res.kind === "need_atom") return res;
          if (res.rendersError)
            return {
              kind: "result",
              rendersError: true,
              rendersEmptyFallback: false,
              nullish: "unknown",
            };
          if (res.rendersEmptyFallback) anyEmpty = true;
        }
        return {
          kind: "result",
          rendersError: false,
          rendersEmptyFallback: anyEmpty,
          nullish: "unknown",
        };
      }
      return {
        kind: "result",
        rendersError: false,
        rendersEmptyFallback: false,
        nullish: "unknown",
      };
    };

    const execRest = (
      frames,
      gatedByError,
      inEmptyBranch,
      assignment,
      budget,
    ) => {
      let currentFrames = frames;
      let currentGated = gatedByError;
      let currentInEmpty = inEmptyBranch;
      while (currentFrames.length > 0) {
        const frame = currentFrames[0];
        const tail = currentFrames.slice(1);
        if (frame.kind === "set_ctx") {
          currentFrames = tail;
          currentGated = frame.gatedByError;
          currentInEmpty = frame.inEmptyBranch;
          continue;
        }
        const stmt = frame.stmt;
        if (!stmt || isFunctionLike(stmt)) {
          currentFrames = tail;
          continue;
        }
        if (ts.isReturnStatement(stmt)) {
          const res = evalExprConcrete(
            stmt.expression,
            new Set(),
            currentGated,
            currentInEmpty,
            assignment,
          );
          if (res.kind === "need_atom")
            return splitAtom(res.atom, assignment, budget, (next) =>
              execRest(
                currentFrames,
                currentGated,
                currentInEmpty,
                next,
                budget,
              ),
            );
          if (res.rendersError) return { ok: true, sawError: true };
          if (res.rendersEmptyFallback) return { ok: false, sawError: false };
          return { ok: true, sawError: false };
        }
        if (ts.isBlock(stmt)) {
          currentFrames = [
            ...stmt.statements.map((s) => ({ kind: "stmt", stmt: s })),
            ...tail,
          ];
          continue;
        }
        if (ts.isIfStatement(stmt)) {
          const c = evalConcrete(stmt.expression, assignment);
          if (c.kind === "need_atom")
            return splitAtom(c.atom, assignment, budget, (next) =>
              execRest(
                currentFrames,
                currentGated,
                currentInEmpty,
                next,
                budget,
              ),
            );
          if (c.value) {
            const tailGated =
              currentGated ||
              (c.gatedTrue &&
                Boolean(stmt.elseStatement) &&
                alwaysReturns(stmt.elseStatement));
            currentFrames = [
              { kind: "stmt", stmt: stmt.thenStatement },
              {
                kind: "set_ctx",
                gatedByError: tailGated,
                inEmptyBranch: currentInEmpty,
              },
              ...tail,
            ];
            currentGated = currentGated || c.gatedTrue;
            currentInEmpty = currentInEmpty || c.emptyGuard === "true";
            continue;
          }
          const tailGated =
            currentGated || (c.gatedFalse && alwaysReturns(stmt.thenStatement));
          if (stmt.elseStatement) {
            currentFrames = [
              { kind: "stmt", stmt: stmt.elseStatement },
              {
                kind: "set_ctx",
                gatedByError: tailGated,
                inEmptyBranch: currentInEmpty,
              },
              ...tail,
            ];
            currentGated = currentGated || c.gatedFalse;
            currentInEmpty = currentInEmpty || c.emptyGuard === "false";
            continue;
          }
          currentFrames = tail;
          currentGated = tailGated;
          currentInEmpty =
            currentInEmpty ||
            (alwaysReturns(stmt.thenStatement) && c.emptyGuard === "false");
          continue;
        }
        currentFrames = tail;
      }
      return { ok: true, sawError: false };
    };

    if (!scope.body) return false;
    const budget = { splits: 0 };
    if (ts.isBlock(scope.body)) {
      const res = execRest(
        scope.body.statements.map((s) => ({ kind: "stmt", stmt: s })),
        false,
        false,
        new Map(),
        budget,
      );
      return res.ok && res.sawError;
    }
    const runExprBody = (assignment) => {
      const res = evalExprConcrete(
        scope.body,
        new Set(),
        false,
        false,
        assignment,
      );
      if (res.kind === "need_atom")
        return splitAtom(res.atom, assignment, budget, runExprBody);
      if (res.rendersError) return { ok: true, sawError: true };
      if (res.rendersEmptyFallback) return { ok: false, sawError: false };
      return { ok: true, sawError: false };
    };
    const res = runExprBody(new Map());
    return res.ok && res.sawError;
  };
  const isEmptyArray = (node) =>
    ts.isArrayLiteralExpression(node) && node.elements.length === 0;
  const hasEmptyFallback = (expression, sourceNames) => {
    if (!expression) return false;
    if (
      ts.isBinaryExpression(expression) &&
      expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    )
      return (
        isEmptyArray(expression.right) &&
        sourceNames.some((name) =>
          expression.left.getText(sourceFile).includes(name),
        )
      );
    if (
      ts.isPropertyAccessExpression(expression) ||
      ts.isElementAccessExpression(expression)
    ) {
      let found = false;
      const visit = (node) => {
        if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
          isEmptyArray(node.right) &&
          sourceNames.some((name) =>
            node.left.getText(sourceFile).includes(name),
          )
        )
          found = true;
        if (!found) node.forEachChild(visit);
      };
      visit(expression);
      return found;
    }
    return false;
  };
  const candidates = [];
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const call = node.initializer;
      const callee = ts.isIdentifier(call.expression)
        ? call.expression.text
        : undefined;
      const isQuery =
        callee === "useQuery" || (callee && queryImports.has(callee));
      if (isQuery && ts.isObjectBindingPattern(node.name)) {
        let dataName;
        let dataFallback = false;
        const errorBindings = [];
        const falseBindings = new Set();
        for (const element of node.name.elements) {
          if (!ts.isIdentifier(element.propertyName ?? element.name)) continue;
          const property = (element.propertyName ?? element.name).text;
          const local = ts.isIdentifier(element.name)
            ? element.name.text
            : undefined;
          if (property === "data" && local) {
            dataName = local;
            dataFallback = Boolean(
              element.initializer && isEmptyArray(element.initializer),
            );
          }
          if (
            [
              "isLoading",
              "isPending",
              "isInitialLoading",
              "isRefetchError",
              "isSuccess",
            ].includes(property) &&
            local
          )
            falseBindings.add(local);
          if (
            ["isError", "error", "status", "isLoadingError"].includes(
              property,
            ) &&
            local
          )
            errorBindings.push({ local, property });
        }
        if (dataName)
          candidates.push({
            dataName,
            dataFallback,
            errorBindings,
            falseBindings,
            declaration: node,
            scope: owningScope(node),
          });
      }
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  for (const candidate of candidates) {
    const listNames = candidate.dataFallback
      ? new Set([candidate.dataName])
      : new Set();
    const countNames = new Set();
    let directJsxFallback = false;
    const inspectFallbacks = (node) => {
      if (isFunctionLike(node) && node !== candidate.scope) return;
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        hasEmptyFallback(node.initializer, [candidate.dataName])
      )
        listNames.add(node.name.text);
      if (
        ts.isVariableDeclaration(node) &&
        (ts.isObjectBindingPattern(node.name) ||
          ts.isArrayBindingPattern(node.name)) &&
        node.initializer?.getText(sourceFile).includes(candidate.dataName)
      )
        for (const element of node.name.elements)
          if (
            ts.isIdentifier(element.name) &&
            element.initializer &&
            isEmptyArray(element.initializer)
          )
            listNames.add(element.name.text);
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer
      ) {
        const initializer = node.initializer.getText(sourceFile);
        if (
          [...listNames].some(
            (name) =>
              initializer.includes(`${name}.length`) ||
              initializer.includes(`${name}?.length`),
          )
        )
          countNames.add(node.name.text);
        if (
          [...listNames].some((name) =>
            new RegExp(`\\b${name}\\b`).test(initializer),
          ) &&
          /\.(?:filter|map|slice|concat|flatMap)\s*\(/u.test(initializer)
        )
          listNames.add(node.name.text);
        if (
          ts.isCallExpression(node.initializer) &&
          ts.isIdentifier(node.initializer.expression) &&
          node.initializer.expression.text === "useMemo" &&
          [...listNames].some((name) => initializer.includes(`${name}.length`))
        )
          countNames.add(node.name.text);
      }
      const jsxExpression = ts.isJsxAttribute(node)
        ? node.initializer && ts.isJsxExpression(node.initializer)
          ? node.initializer.expression
          : undefined
        : ts.isJsxSpreadAttribute(node) && ts.isJsxExpression(node.expression)
          ? node.expression.expression
          : undefined;
      if (
        jsxExpression &&
        hasEmptyFallback(jsxExpression, [candidate.dataName])
      )
        directJsxFallback = true;
      if (
        (ts.isJsxAttribute(node) || ts.isJsxSpreadAttribute(node)) &&
        node.getText(sourceFile).includes(candidate.dataName) &&
        /\?\?\s*\[\s*\]/u.test(node.getText(sourceFile))
      )
        directJsxFallback = true;
      node.forEachChild(inspectFallbacks);
    };
    inspectFallbacks(candidate.scope);
    if (listNames.size === 0 && !directJsxFallback) continue;
    const containsEmptyState = (node) => {
      if (!node) return false;
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        /^(?:Empty|EmptyState|Empty[A-Z])/u.test(
          node.tagName.getText(sourceFile),
        )
      )
        return true;
      const nodeText = node.getText(sourceFile);
      if (
        nodeText.includes("common:empty.") ||
        /\.empty(?:Title|Description|Message)?["'`]/u.test(nodeText)
      )
        return true;
      let found = false;
      node.forEachChild((child) => {
        if (!found && containsEmptyState(child)) found = true;
      });
      return found;
    };
    let rendersEmpty = directJsxFallback;
    const visitEmpty = (node) => {
      if (isFunctionLike(node) && node !== candidate.scope) return;
      const text = node.getText(sourceFile);
      const listEmptyCondition =
        [...listNames].some((name) =>
          new RegExp(
            `\\b${name}\\s*(?:\\.length|\\?\\.length)(?:[^&|]*===?\\s*0)?|!\\s*${name}\\b`,
          ).test(text),
        ) ||
        [...countNames].some((name) =>
          new RegExp(`\\b${name}\\s*===?\\s*0|!\\s*${name}\\b`).test(text),
        );
      if (
        listEmptyCondition &&
        ts.isConditionalExpression(node) &&
        (containsEmptyState(node.whenTrue) ||
          containsEmptyState(node.whenFalse))
      )
        rendersEmpty = true;
      if (
        listEmptyCondition &&
        ts.isBinaryExpression(node) &&
        (containsEmptyState(node.left) || containsEmptyState(node.right))
      )
        rendersEmpty = true;
      node.forEachChild(visitEmpty);
    };
    visitEmpty(candidate.scope);
    if (!rendersEmpty) continue;
    if (
      errorHandledInRenderPath(
        {
          errorBindings: candidate.errorBindings,
          falseBindings: candidate.falseBindings,
          dataName: candidate.dataName,
          dataFallback: candidate.dataFallback,
          listNames,
          countNames,
        },
        candidate.scope,
        candidate.declaration,
      )
    )
      continue;
    return true;
  }
  return false;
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
      const snapshot = api.createSnapshot({ openFiles: files });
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
    const snapshot = createRepoSnapshot(api, repoRoot, { openFiles: files });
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
 * (`typescript/sync`) parses files on disk, not in-memory strings, and a unit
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
      const snapshot = api.createSnapshot({ openFiles: [file] });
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
    const snapshot = createRepoSnapshot(api, repoRoot, { openFiles: files });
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
