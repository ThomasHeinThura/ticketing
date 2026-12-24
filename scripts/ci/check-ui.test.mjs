/**
 * check:ui — unit tests for the pure Radix-import-scan and KNOWN-RADIX.md-table-parsing
 * functions, against fixture strings built inline here — never the real repo tree or the
 * real KNOWN-RADIX.md, so a future edit to either cannot make this suite pass or fail for
 * the wrong reason.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  baseUiImportsIn,
  checkLayoutAgainstBaseline,
  checkLayoutBaselineRatchet,
  isBaseUiBoundaryViolation,
  isBaseUiSpecifier,
  layoutViolationsIn,
  parseKnownRadixTable,
  parsePortalSourceExclusions,
  portalUtilityTokenDelta,
  portalUtilityTokenDeltaForExclusions,
  portalUtilityTokensAtBaseRef,
  radixImportsIn,
  rawElementsIn,
  stripTailwindVariants,
} from "./check-ui.mjs";

function table(rows) {
  return [
    "# Known Radix references",
    "",
    "Some prose that mentions @radix-ui/react-slot without it being a table row.",
    "",
    "| File | Package | Reason |",
    "| --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

describe("check:ui — radixImportsIn", () => {
  it('finds a named-import `from "@radix-ui/react-slot"`', () => {
    const source = 'import { Slot } from "@radix-ui/react-slot";\n';
    assert.deepEqual(radixImportsIn(source), ["@radix-ui/react-slot"]);
  });

  it("finds the bare `radix-ui` umbrella package", () => {
    const source = 'import { Slot } from "radix-ui";\n';
    assert.deepEqual(radixImportsIn(source), ["radix-ui"]);
  });

  it("finds a `radix-ui/<subpath>` import of the umbrella package (B1 regression)", () => {
    // `radix-ui@1.6.7` ships a `"./*"` wildcard export map, so `radix-ui/slot` is a real,
    // resolvable import of the umbrella package — the same capability as the bare `radix-ui`
    // or `@radix-ui/react-slot` import, and must be caught the same way.
    const source = 'import { Slot } from "radix-ui/slot";\n';
    assert.deepEqual(radixImportsIn(source), ["radix-ui/slot"]);
  });

  it("finds other `radix-ui/<subpath>` imports, not just `/slot` (B1 regression)", () => {
    const source = [
      'import { Dialog } from "radix-ui/dialog";',
      'import { Popover } from "radix-ui/popover";',
    ].join("\n");
    assert.deepEqual(radixImportsIn(source), [
      "radix-ui/dialog",
      "radix-ui/popover",
    ]);
  });

  it("does not false-positive on a package whose name merely starts with `radix-ui` (B1 regression)", () => {
    const source = 'import { x } from "radix-ui-extras/something";\n';
    // Not the umbrella package or one of its subpaths — a different, unrelated package name
    // that happens to share a prefix. `radix-ui-extras` is not `radix-ui` followed by `/`.
    assert.deepEqual(radixImportsIn(source), []);
  });

  it("finds a dynamic import() and a require()", () => {
    const source = [
      'const x = await import("@radix-ui/react-dialog");',
      'const y = require("radix-ui");',
    ].join("\n");
    assert.deepEqual(radixImportsIn(source), [
      "@radix-ui/react-dialog",
      "radix-ui",
    ]);
  });

  it("finds a member-call require, e.g. module.require(...) (Opus review #413 F1 -- a regression against main's regex, which caught this via \\brequire\\s*\\()", () => {
    const source = 'const y = module.require("radix-ui");\n';
    assert.deepEqual(radixImportsIn(source), ["radix-ui"]);
  });

  it("does not treat a renamed/reassigned require as a real require call (documented accepted limit, unchanged)", () => {
    const source = ["const req = require;", 'const y = req("radix-ui");'].join(
      "\n",
    );
    assert.deepEqual(radixImportsIn(source), []);
  });

  it('finds a side-effect-only `import "radix-ui"` with no `from`', () => {
    const source = 'import "radix-ui";\n';
    assert.deepEqual(radixImportsIn(source), ["radix-ui"]);
  });

  it("does not double-count a named import with `from` (only the `from` branch matches)", () => {
    const source = 'import { Slot } from "@radix-ui/react-slot";\n';
    assert.deepEqual(radixImportsIn(source), ["@radix-ui/react-slot"]);
  });

  it('finds a re-export `export { Slot } from "@radix-ui/react-slot"`', () => {
    const source = 'export { Slot } from "@radix-ui/react-slot";\n';
    assert.deepEqual(radixImportsIn(source), ["@radix-ui/react-slot"]);
  });

  it("ignores an ordinary, unrelated import", () => {
    const source = 'import * as React from "react";\n';
    assert.deepEqual(radixImportsIn(source), []);
  });

  it("ignores a comment that merely mentions a Radix package name, since it is not import syntax", () => {
    const source = [
      "// Replaces @radix-ui/react-slot with a local implementation.",
      '/* also mentions "radix-ui" here */',
      'import * as React from "react";',
    ].join("\n");
    assert.deepEqual(radixImportsIn(source), []);
  });

  it("does not false-positive on a package whose name merely starts with the same letters", () => {
    const source = 'import { x } from "@radix-ui-extras/something";\n';
    // Not a real Radix scope — starts with "@radix-ui" but is a different package name
    // once you look past the prefix ("@radix-ui-extras", not "@radix-ui/...").
    assert.deepEqual(radixImportsIn(source), []);
  });

  it("finds more than one Radix import in the same file", () => {
    const source = [
      'import { Slot } from "@radix-ui/react-slot";',
      'import { Dialog } from "@radix-ui/react-dialog";',
    ].join("\n");
    assert.deepEqual(radixImportsIn(source), [
      "@radix-ui/react-slot",
      "@radix-ui/react-dialog",
    ]);
  });

  it("ignores a legitimate packages/ui re-export, not a Radix import", () => {
    const source = 'export { Button } from "@taskdesk/ui";\n';
    assert.deepEqual(radixImportsIn(source), []);
  });

  // #255 — three evasions of the old regex, all real and resolvable at runtime, found by
  // #253's round-2 Opus review. A real parser (this file's own header explains why and
  // how) closes all three, plus the general class behind them, rather than adding a fourth
  // special case to a regex.

  it("finds a Unicode-escaped specifier (#255 finding 1)", () => {
    // `\\u{72}` is one literal backslash-u escape sequence in the FIXTURE text (the double
    // backslash below escapes to a single backslash in this file's own source) — it is not
    // decoded here, only when check-ui.mjs's real parser reads the fixture file itself,
    // exactly like a JS engine decodes it at runtime. `\u{72}` is "r":
    // `"\u{72}adix-ui/slot"` resolves to `radix-ui/slot` and must be caught the same as the
    // plain spelling — the old regex saw only the literal backslash-u source text and
    // missed it.
    const source = 'import { Slot } from "\\u{72}adix-ui/slot";\n';
    assert.deepEqual(radixImportsIn(source), ["radix-ui/slot"]);
  });

  it("finds an import with a block comment between `from` and the specifier (#255 finding 2)", () => {
    const source = 'import { Slot } from /*c*/ "radix-ui/slot";\n';
    assert.deepEqual(radixImportsIn(source), ["radix-ui/slot"]);
  });

  it("finds an import with a line comment between `from` and the specifier, on its own line (#255 finding 2 variant)", () => {
    const source = [
      "import { Slot } from // why is this here",
      '  "radix-ui/slot";',
    ].join("\n");
    assert.deepEqual(radixImportsIn(source), ["radix-ui/slot"]);
  });

  it("finds a no-substitution template-literal dynamic import (#255 finding 3)", () => {
    const source = "const x = import(`radix-ui/slot`);\n";
    assert.deepEqual(radixImportsIn(source), ["radix-ui/slot"]);
  });

  it("finds a no-substitution template-literal require() the same way", () => {
    const source = "const x = require(`@radix-ui/react-dialog`);\n";
    assert.deepEqual(radixImportsIn(source), ["@radix-ui/react-dialog"]);
  });

  it("does not resolve a dynamic import whose specifier has a template substitution (accepted limit, unchanged)", () => {
    // A genuinely computed specifier was never resolvable by the old regex either — this
    // is not a new gap, and must not become a false positive now that imports are found by
    // shape (any dynamic import call) rather than by matching quoted text.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the ${pkg} is the FIXTURE text under test (a template substitution check-ui.mjs's parser must not resolve), not a mistaken interpolation in this file's own source.
    const source = "const pkg = 'radix-ui/slot'; import(`${pkg}`);\n";
    assert.deepEqual(radixImportsIn(source), []);
  });
});

describe("check:ui — G1a rawElementsIn", () => {
  it("finds each forbidden raw native element from real JSX AST nodes", () => {
    const source =
      "export const Fixture = () => <><button/><input/><select/><textarea/><dialog/></>;";
    assert.deepEqual(
      rawElementsIn(source).map(({ tag }) => tag),
      ["button", "input", "select", "textarea", "dialog"],
    );
  });

  it("ignores custom components and tag-like text or comments", () => {
    const source = [
      "// <button> in a comment is not JSX.",
      'const text = "<input>";',
      "export const Fixture = () => <><Button/><Select/><textareaComponent/></>;",
    ].join("\n");
    assert.deepEqual(rawElementsIn(source), []);
  });

  it("allows one immediately preceding ui-exempt reason for one native element", () => {
    const source = [
      "const fixture = (",
      "  // ui-exempt: this test checks native browser form serialization",
      "  <button /><input />",
      ");",
    ].join("\n");
    assert.deepEqual(
      rawElementsIn(source).map(({ tag }) => tag),
      ["input"],
    );
  });

  it("finds library inputs that render a native picker", () => {
    const source = [
      "export const Fixture = () => (<>",
      '  <Input type="date" /><Input type={"time"} /><Input type="checkbox" />',
      '  <Input type="radio" /><Input type="datetime-local" />',
      "</>);",
    ].join("\n");
    assert.deepEqual(
      rawElementsIn(source).map(({ tag }) => tag),
      [
        'Input type="date"',
        'Input type="time"',
        'Input type="checkbox"',
        'Input type="radio"',
        'Input type="datetime-local"',
      ],
    );
  });

  it("allows library inputs with text-like or dynamic types", () => {
    const source =
      'export const Fixture = ({ t }) => <><Input /><Input type="text" /><Input type="email" /><Input type={t} /><Input type="file" /></>;';
    assert.deepEqual(rawElementsIn(source), []);
  });

  it("finds native title tooltips on interactive hosts", () => {
    const source = [
      "export const Fixture = ({ label }) => (<>",
      '  <Button title="Add row" /><a href="/x" title={label}>x</a>',
      '  <Link to="/x" title={label} /><SidebarMenuButton title={label} />',
      "</>);",
    ].join("\n");
    assert.deepEqual(
      rawElementsIn(source).map(({ tag }) => tag),
      ["Button title", "a title", "Link title", "SidebarMenuButton title"],
    );
  });

  it("allows title on non-interactive elements and named controls without title", () => {
    const source = [
      "export const Fixture = ({ label }) => (<>",
      '  <span title={label}>long text</span><Button aria-label="Add row" />',
      '  <ActionTooltip label="Add row"><Button aria-label="Add row" /></ActionTooltip>',
      "</>);",
    ].join("\n");
    assert.deepEqual(rawElementsIn(source), []);
  });

  it("does not accept empty, distant, or non-directive comments as exemptions", () => {
    const source = [
      "// ui-exempt:",
      "const fixture = (",
      "  // ui-exempt: native input fixture",
      "  // intervening comment",
      "  <input />",
      ");",
    ].join("\n");
    assert.deepEqual(
      rawElementsIn(source).map(({ tag }) => tag),
      ["input"],
    );
  });

  it("rejects bare <SelectValue /> without children or <Select items={...}> and allows labelled ones", () => {
    const bare = [
      "export const Fixture = () => (<>",
      '  <Select value="all"><SelectTrigger><SelectValue /></SelectTrigger></Select>',
      '  <Select value="all"><SelectTrigger><SelectValue placeholder="Pick" /></SelectTrigger></Select>',
      '  <Select value="all"><SelectTrigger><SelectValue>   </SelectValue></SelectTrigger></Select>',
      '  <Select value="all"><SelectTrigger><SelectValue>{/* empty */}</SelectValue></SelectTrigger></Select>',
      "</>);",
    ].join("\n");
    assert.deepEqual(
      rawElementsIn(bare).map(({ tag }) => tag),
      ["SelectValue", "SelectValue", "SelectValue", "SelectValue"],
    );

    const labelled = [
      "export const Fixture = ({ items, label }) => (<>",
      '  <Select items={items} value="all"><SelectTrigger><SelectValue /></SelectTrigger></Select>',
      '  <Select value="all"><SelectTrigger><SelectValue>{label}</SelectValue></SelectTrigger></Select>',
      '  <Select value="all"><SelectTrigger><SelectValue children={label} /></SelectTrigger></Select>',
      "</>);",
    ].join("\n");
    assert.deepEqual(rawElementsIn(labelled), []);
  });
});

describe("check:ui — G1b Base UI package boundary", () => {
  it("matches the Base UI package root and subpaths", () => {
    assert.equal(isBaseUiSpecifier("@base-ui/react"), true);
    assert.equal(isBaseUiSpecifier("@base-ui/react/button"), true);
  });

  it("does not match similar but unrelated package names", () => {
    assert.equal(isBaseUiSpecifier("@base-ui/react-extra"), false);
    assert.equal(isBaseUiSpecifier("@base-ui/reactive"), false);
  });

  it("finds actual Base UI imports, including package subpaths, through the AST", () => {
    const source = [
      'import { Button } from "@base-ui/react/button";',
      'const lazy = import("@base-ui/react");',
      'import { NotBaseUI } from "@base-ui/react-extra";',
    ].join("\n");
    assert.deepEqual(baseUiImportsIn(source), [
      "@base-ui/react/button",
      "@base-ui/react",
    ]);
  });

  it("rejects Base UI imports outside packages/ui and permits the package itself", () => {
    assert.equal(
      isBaseUiBoundaryViolation(
        "apps/web/src/example.tsx",
        "@base-ui/react/button",
      ),
      true,
    );
    assert.equal(
      isBaseUiBoundaryViolation(
        "packages/ui/src/button.tsx",
        "@base-ui/react/button",
      ),
      false,
    );
    assert.equal(
      isBaseUiBoundaryViolation(
        "packages/ui-extra/src/example.tsx",
        "@base-ui/react/button",
      ),
      true,
    );
  });
});

describe("check:ui — parseKnownRadixTable — the correct shape", () => {
  it("a table with zero data rows parses to an empty array", () => {
    assert.deepEqual(parseKnownRadixTable(table([])), []);
  });

  it("a table with one well-formed data row parses it", () => {
    const rows = parseKnownRadixTable(
      table([
        "| apps/web/src/components/ui/example.tsx | @radix-ui/react-select | pending Base UI equivalent |",
      ]),
    );
    assert.deepEqual(rows, [
      {
        file: "apps/web/src/components/ui/example.tsx",
        pkg: "@radix-ui/react-select",
        reason: "pending Base UI equivalent",
      },
    ]);
  });

  it("multiple data rows all parse, in order", () => {
    const rows = parseKnownRadixTable(
      table([
        "| a.tsx | @radix-ui/react-select | r1 |",
        "| b.tsx | radix-ui | r2 |",
      ]),
    );
    assert.deepEqual(
      rows.map((r) => r.file),
      ["a.tsx", "b.tsx"],
    );
    assert.deepEqual(
      rows.map((r) => r.pkg),
      ["@radix-ui/react-select", "radix-ui"],
    );
  });
});

describe("check:ui — parseKnownRadixTable — malformed input is a hard failure", () => {
  it("throws when the document has no table at all", () => {
    assert.throws(
      () =>
        parseKnownRadixTable("# Known Radix references\n\nNo table here.\n"),
      /contains no GFM table/,
    );
  });

  it("throws when the header cells do not match the fixed column set", () => {
    const source = ["| File | Pkg | Why |", "| --- | --- | --- |", ""].join(
      "\n",
    );
    assert.throws(() => parseKnownRadixTable(source), /fixed/);
  });

  it("throws when the header has the wrong number of columns", () => {
    const source = ["| File | Package |", "| --- | --- |", ""].join("\n");
    assert.throws(() => parseKnownRadixTable(source), /fixed/);
  });

  it("throws when the second line is not a GFM separator row", () => {
    const source = [
      "| File | Package | Reason |",
      "| a.tsx | radix-ui | oops, no separator row |",
      "",
    ].join("\n");
    assert.throws(() => parseKnownRadixTable(source), /separator row/);
  });

  it("throws when a data row has the wrong number of cells", () => {
    const source = table(["| a.tsx | radix-ui |"]);
    assert.throws(() => parseKnownRadixTable(source), /cell\(s\)/);
  });

  it("throws when a data row has an empty File or Package cell", () => {
    const source = table(["|  | radix-ui | reason |"]);
    assert.throws(() => parseKnownRadixTable(source), /empty File or Package/);
  });
});

describe("check:ui — layoutViolationsIn L1 nested scroll owners", () => {
  const file = "apps/web/src/components/example.tsx";

  it("flags overflow plus sizing without data-scroll-owner", () => {
    const source =
      'export const X = () => <div className="h-full overflow-y-auto">x</div>;';
    assert.deepEqual(
      layoutViolationsIn(source, file).map(({ rule }) => rule),
      ["L1"],
    );
  });

  it("flags responsive overflow plus sizing utilities", () => {
    const source =
      'export const X = () => <div className="md:h-full md:overflow-y-auto">x</div>;';
    assert.deepEqual(
      layoutViolationsIn(source, file).map(({ rule }) => rule),
      ["L1"],
    );
  });

  it("accepts the same owner when data-scroll-owner is present", () => {
    const source =
      'export const X = () => <div data-scroll-owner="page" className="h-full overflow-y-auto">x</div>;';
    assert.equal(
      layoutViolationsIn(source, file).some(({ rule }) => rule === "L1"),
      false,
    );
  });

  it("extracts static classes through cn() and both ternary branches", () => {
    const source =
      'export const X = ({on}) => <div className={cn("flex-1", on ? "overflow-auto" : "overflow-y-scroll")}>x</div>;';
    assert.deepEqual(
      layoutViolationsIn(source, file).map(({ rule }) => rule),
      ["L1"],
    );
  });

  it("ignores horizontal-only overflow-x-auto for the vertical-scroll owner rule", () => {
    const source =
      'export const X = () => <div className="h-full overflow-x-auto">x</div>;';
    assert.equal(
      layoutViolationsIn(source, file).some(({ rule }) => rule === "L1"),
      false,
    );
  });

  it("does not flag primitive files excluded because they own overlay or navigation scroll", () => {
    const source =
      'export const X = () => <div className="h-full overflow-y-auto">x</div>;';
    assert.equal(
      layoutViolationsIn(source, "packages/ui/src/components/sidebar.tsx")
        .length,
      0,
    );
  });
});

describe("check:ui — layoutViolationsIn L2 viewport sizing", () => {
  it("flags h-svh in ordinary routed content", () => {
    const source = 'export const X = () => <div className="h-svh">x</div>;';
    assert.deepEqual(
      layoutViolationsIn(source, "apps/web/src/components/example.tsx").map(
        ({ rule }) => rule,
      ),
      ["L2"],
    );
  });

  it("flags arbitrary 100vh sizing in ordinary routed content", () => {
    const source = 'export const X = () => <div className="h-[100vh]">x</div>;';
    assert.equal(
      layoutViolationsIn(source, "apps/web/src/components/example.tsx").some(
        ({ rule }) => rule === "L2",
      ),
      true,
    );
  });

  it("flags a literal inline viewport height in ordinary routed content", () => {
    const source =
      'export const X = () => <div style={{ height: "100vh" }}>x</div>;';
    assert.deepEqual(
      layoutViolationsIn(source, "apps/web/src/components/example.tsx").map(
        ({ rule }) => rule,
      ),
      ["L2"],
    );
  });

  it("allows viewport sizing in the documented agent root shell", () => {
    const source =
      'export const X = () => <div className="min-h-screen">x</div>;';
    assert.equal(
      layoutViolationsIn(source, "apps/web/src/routes/agent/__root.tsx").some(
        ({ rule }) => rule === "L2",
      ),
      false,
    );
  });
});

describe("check:ui — layoutViolationsIn L3 tables", () => {
  const file = "apps/web/src/components/example.tsx";

  it("flags a Table without scrollLabel", () => {
    const source = "export const X = () => <Table><tr /></Table>;";
    assert.deepEqual(
      layoutViolationsIn(source, file).map(({ rule }) => rule),
      ["L3"],
    );
  });

  it("accepts a Table with scrollLabel", () => {
    const source =
      'export const X = () => <Table scrollLabel="Users"><tr /></Table>;';
    assert.equal(
      layoutViolationsIn(source, file).some(({ rule }) => rule === "L3"),
      false,
    );
  });

  it("flags an overflow-x ancestor wrapping a Table", () => {
    const source =
      'export const X = () => <div className="overflow-x-auto"><section><Table scrollLabel="Users" /></section></div>;';
    const violations = layoutViolationsIn(source, file);
    assert.equal(violations.length, 1);
    assert.match(violations[0].message, /second horizontal scroll owner/);
  });

  it("flags a responsive overflow-x ancestor wrapping a Table", () => {
    const source =
      'export const X = () => <div className="sm:overflow-x-auto"><Table scrollLabel="Items" /></div>;';
    assert.deepEqual(
      layoutViolationsIn(source, file).map(({ rule }) => rule),
      ["L3"],
    );
  });

  it("does not treat a non-wrapping overflow-x sibling as a table wrapper", () => {
    const source =
      'export const X = () => <div><div className="overflow-x-auto" /><Table scrollLabel="Users" /></div>;';
    assert.equal(
      layoutViolationsIn(source, file).some(({ rule }) => rule === "L3"),
      false,
    );
  });

  it("does not apply the Table rule under packages/ui", () => {
    const source = "export const X = () => <Table><tr /></Table>;";
    assert.equal(
      layoutViolationsIn(source, "packages/ui/src/components/table.tsx").some(
        ({ rule }) => rule === "L3",
      ),
      false,
    );
  });
});

describe("check:ui — layoutViolationsIn L4 labels and alerts", () => {
  const file = "apps/web/src/components/example.tsx";

  it("flags raw label and paragraph role alert", () => {
    const source =
      'export const X = () => <div><label>Name</label><p role="alert">Bad</p></div>;';
    assert.deepEqual(
      layoutViolationsIn(source, file).map(({ rule }) => rule),
      ["L4", "L4"],
    );
  });

  it("does not change rawElementsIn: those two elements remain outside the G1a raw-control set", () => {
    const source =
      'export const X = () => <div><label>Name</label><p role="alert">Bad</p></div>;';
    assert.deepEqual(rawElementsIn(source), []);
  });
});

describe("check:ui — layoutViolationsIn L6 fallback route headers", () => {
  const source = 'export const X = () => <Layout.Header title="Inbox" />;';

  it("flags Layout.Header in a WorkspaceLayout fallback route", () => {
    assert.deepEqual(
      layoutViolationsIn(
        source,
        "apps/web/src/routes/agent/_layout/_authenticated/agent/inbox.tsx",
      ).map(({ rule }) => rule),
      ["L6"],
    );
  });

  it("allows Layout.Header in the bypassed triage route", () => {
    assert.equal(
      layoutViolationsIn(
        source,
        "apps/web/src/routes/agent/_layout/_authenticated/agent/triage.tsx",
      ).some(({ rule }) => rule === "L6"),
      false,
    );
  });

  it("allows Layout.Header in bypassed settings, work-item, and project routes", () => {
    for (const file of [
      "apps/web/src/routes/agent/_layout/_authenticated/agent/settings/index.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/work-items/$key.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/work.tsx",
    ]) {
      assert.equal(
        layoutViolationsIn(source, file).some(({ rule }) => rule === "L6"),
        false,
        file,
      );
    }
  });

  it("flags Layout.Header in project settings because that path uses the fallback shell", () => {
    assert.deepEqual(
      layoutViolationsIn(
        source,
        "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/settings.tsx",
      ).map(({ rule }) => rule),
      ["L6"],
    );
  });

  it("allows Layout.Header in every canonical project-frame route", () => {
    const routeFiles = [
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/work.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/backlog.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/prerequisites.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/team.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/documents.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/timeline.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/cycles.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/cycles_.$cycleId.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/modules.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/modules_.$moduleId.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/pages.tsx",
      "apps/web/src/routes/agent/_layout/_authenticated/agent/projects/$projectKey/pages_.$pageId.tsx",
    ];
    for (const file of routeFiles) {
      assert.equal(
        layoutViolationsIn(source, file).some(({ rule }) => rule === "L6"),
        false,
        file,
      );
    }
  });
});

describe("check:ui — layoutViolationsIn L5 empty-on-error", () => {
  it("flags a query-backed empty fallback without an error-state check", () => {
    const source =
      'import { useQuery } from "@tanstack/react-query"; export function X(){ const { data = [] } = useQuery({ queryKey: ["x"], queryFn: getItems }); return data.length ? <List /> : <EmptyState />; }';
    assert.deepEqual(
      layoutViolationsIn(source, "apps/web/src/components/example.tsx").map(
        ({ rule }) => rule,
      ),
      ["L5"],
    );
  });

  it("allows an explicit error state", () => {
    const source =
      'import { useQuery } from "@tanstack/react-query"; export function X(){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return isError ? <Alert /> : data.length ? <List /> : <EmptyState />; }';
    assert.deepEqual(
      layoutViolationsIn(source, "apps/web/src/components/example.tsx").map(
        ({ rule }) => rule,
      ),
      [],
    );
  });

  const flagsL5 = (source) =>
    layoutViolationsIn(source, "apps/web/src/components/example.tsx").some(
      ({ rule }) => rule === "L5",
    );

  it("flags aliased query data and nested optional list fallbacks", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function X(){ const { data: items = [] } = useQuery({ queryKey:["x"], queryFn:getItems }); return items.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useGetMembers } from "@/hooks/queries/workspace/use-get-members"; function X(){ const { data } = useGetMembers(); const members = data?.members ?? []; return members.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { usePendingInvitations } from "@/hooks/queries/invitation/use-pending-invitations"; function X(){ const { data: invitations = [] } = usePendingInvitations(); return invitations.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
  });

  it("does not accept unrelated status, comments, or unused error bindings", () => {
    for (const source of [
      'import { useQuery } from "@tanstack/react-query"; function X(){ const { data = [] } = useQuery({ queryKey:["x"], queryFn:getItems }); return data.length === 0 ? <Empty status="active" /> : <List />; }',
      'import { useQuery } from "@tanstack/react-query"; function X(){ const { data = [] } = useQuery({ queryKey:["x"], queryFn:getItems }); /* isError and error are handled */ return data.length === 0 ? <Empty /> : <List />; }',
      'import { useQuery } from "@tanstack/react-query"; function X(){ const { data = [], isError } = useQuery({ queryKey:["x"], queryFn:getItems }); return data.length === 0 ? <Empty /> : <List />; }',
    ])
      assert.equal(flagsL5(source), true);
  });

  it("accepts handling the same query error before the empty state", () => {
    assert.equal(
      flagsL5(
        'import { usePendingInvitations } from "@/hooks/queries/invitation/use-pending-invitations"; function X(){ const { data: invitations = [], isError, refetch } = usePendingInvitations(); return isError ? <Alert><button onClick={refetch}>Retry</button></Alert> : invitations.length === 0 ? <Empty /> : <List />; }',
      ),
      false,
    );
    assert.equal(
      flagsL5(
        'import { useGetMembers } from "@/hooks/queries/workspace/use-get-members"; function X(){ const { data, isError, refetch } = useGetMembers(); const members = data?.members ?? []; return isError ? <Alert><button onClick={refetch}>Retry</button></Alert> : members.length === 0 ? <Empty /> : <List />; }',
      ),
      false,
    );
  });

  it("flags the workspace members child prop fallback", () => {
    assert.equal(
      flagsL5(
        'import { useGetFullWorkspace } from "@/hooks/queries/workspace/use-get-full-workspace"; function WorkspaceMembersContent(){ const { data: workspace } = useGetFullWorkspace(); return <MembersTable users={workspace?.members ?? []} invitations={workspace?.pendingInvitations ?? []} />; }',
      ),
      true,
    );
  });

  it("tracks derived task lists and counts", () => {
    assert.equal(
      flagsL5(
        'import useGetTaskRelations from "@/hooks/queries/task-relation/use-get-task-relations"; function TaskRelations(){ const { data: relations = [] } = useGetTaskRelations(); const nonSubtaskRelations = relations.filter((rel) => rel.relationType !== "subtask"); const totalCount = nonSubtaskRelations.length; return totalCount === 0 && <p>{t("tasksExtra:relations.empty")}</p>; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import useGetTaskRelations from "@/hooks/queries/task-relation/use-get-task-relations"; function TaskSubtasks(){ const { data: relations = [] } = useGetTaskRelations(); const subtasks = relations.filter((rel) => rel.relationType === "subtask").map((rel) => rel.task).filter(Boolean); const totalCount = subtasks.length; return totalCount === 0 && <p>{t("tasksExtra:subtasks.empty")}</p>; }',
      ),
      true,
    );
  });

  it("isolates same-name bindings from sibling components", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data = [] } = useQuery({ queryKey: ["x"], queryFn: getItems }); return data.length === 0 ? <Empty /> : <List />; } function Child({ isError }) { return isError ? <Alert /> : null; }',
      ),
      true,
    );
  });

  it("ignores query error names shadowed by a block binding", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); { const isError = false; isError; } return data.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
  });

  it("uses every destructured error binding instead of the last status binding", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data = [], isError, status } = useQuery({ queryKey: ["x"], queryFn: getItems }); return isError ? <Alert /> : data.length === 0 ? <Empty /> : <List />; }',
      ),
      false,
    );
  });

  it("flags an unrelated alert when query error is only read for a metric", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ mutationError }){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const metric = isError ? 1 : 0; return <>{mutationError ? <Alert>{metric}</Alert> : null}{data.length === 0 ? <Empty /> : <List />}</>; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ mutationError }){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return <>{mutationError ? <Alert /> : null}{isError ? <Alert /> : data.length === 0 ? <Empty /> : <List />}</>; }',
      ),
      false,
    );
  });

  it("flags dropped error banners and success-only compound alerts", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const errorBanner = isError ? <Alert /> : null; return data.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return invitations.length === 0 ? (isError ? loadError : <Empty />) : <>{loadError}<Table /></>; }',
      ),
      false,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ mutationError }){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return !isError && mutationError ? <Alert /> : data.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ mutationError }){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const ok = !isError; return ok && mutationError ? <Alert /> : data.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
  });

  it("flags success-branch banners, nested dead alerts, and early error returns", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return !isError ? loadError : data.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isLoading }){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return !isError && isLoading ? (isError ? <Alert /> : <Skeleton />) : data.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); if (isError) return data.length === 0 ? <Empty /> : <List />; return isError ? <Alert /> : <List />; }',
      ),
      true,
    );
  });

  it("flags unreachable alerts after conditional early returns and refresh-only alerts", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: workspace, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); if (isError && !workspace) return <MembersTable users={workspace?.members ?? []} />; return isError && !workspace ? <Alert /> : <MembersTable users={workspace?.members ?? []} />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ flag }){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); if (isError && flag) return data.length === 0 ? <Empty /> : <List />; return isError && flag ? <Alert /> : data.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ flag }){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); if (isError && flag) return data.length === 0 ? <Empty /> : <List />; return flag && isError ? <Alert /> : data.length === 0 ? <Empty /> : <List />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return invitations.length === 0 ? <Empty /> : <>{loadError}<Table /></>; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return invitations.length > 0 ? <>{loadError}<Table /></> : <Empty />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; const hasItems = invitations.length > 0; return !hasItems ? <Empty /> : <>{loadError}<Table /></>; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; if (invitations.length === 0) return <Empty />; return invitations.length === 0 ? <>{loadError}<Empty /></> : <>{loadError}<Table /></>; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return invitations.length === 0 ? <Alert>{t("common:empty.title")}</Alert> : <Table />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ placeholderVisible }){ const { data: workspace, isLoading, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return !isError && (isLoading || (placeholderVisible && workspace)) ? <Skeleton /> : isError ? <Alert /> : <MembersTable users={workspace?.members ?? []} />; }',
      ),
      false,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return invitations.length === 0 ? (isError ? loadError : <Empty />) : <>{loadError}<Table /></>; }',
      ),
      false,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); if (!isError) return data.length === 0 ? <Empty /> : <List />; return <Alert />; }',
      ),
      false,
    );
  });

  it("splits on leaf atoms for nested/flat early returns and treats isRefetchError as false initially", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isInviteOpen, placeholderVisible }){ const { data: workspace, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); if (isInviteOpen) { if (isError && placeholderVisible) return <MembersTable users={workspace?.members ?? []} />; } return isError && isInviteOpen && placeholderVisible ? <Alert /> : <MembersTable users={workspace?.members ?? []} />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isInviteOpen, placeholderVisible }){ const { data: workspace, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); if (isInviteOpen && isError && placeholderVisible) return <MembersTable users={workspace?.members ?? []} />; return isError && isInviteOpen && placeholderVisible ? <Alert /> : <MembersTable users={workspace?.members ?? []} />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isInviteOpen, placeholderVisible }){ const { data: workspace, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const a = !isInviteOpen; if (!(a || !placeholderVisible)) return <MembersTable users={workspace?.members ?? []} />; return isError && placeholderVisible && isInviteOpen ? <Alert /> : <MembersTable users={workspace?.members ?? []} />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isRefetchError: isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return invitations.length === 0 ? (isError ? loadError : <Empty />) : <>{loadError}<Table /></>; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError, isRefetchError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return invitations.length === 0 ? (isRefetchError ? <Alert /> : <Empty />) : <>{isError ? <Alert /> : null}<Table /></>; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); if (isError) { log(); } return invitations.length === 0 ? <Alert>{t("common:empty.title")}</Alert> : <Table />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isLoadingError: isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return invitations.length === 0 ? (isError ? loadError : <Empty />) : <>{loadError}<Table /></>; }',
      ),
      false,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ placeholderVisible }){ const { data: workspace, isLoading, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return !isError && (isLoading || (placeholderVisible && workspace)) ? <Skeleton /> : isError ? <Alert /> : <MembersTable users={workspace?.members ?? []} />; }',
      ),
      false,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return invitations.length === 0 ? (isError ? loadError : <Empty />) : <>{loadError}<Table /></>; }',
      ),
      false,
    );
  });

  it("rejects partial alert coverage when another reachable branch renders a silent empty fallback", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isInviteOpen, placeholderVisible }){ const { data: workspace, isLoading, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const showLoadError = isInviteOpen ? false : isError; return !isError && (isLoading || (placeholderVisible && workspace)) ? <Skeleton /> : showLoadError ? <Alert /> : <MembersTable users={workspace?.members ?? []} invitations={workspace?.pendingInvitations ?? []} />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isInviteOpen, placeholderVisible }){ const { data: workspace, isLoading, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const showLoadError = isInviteOpen ? false : isError; return (isLoading || (placeholderVisible && workspace)) ? <Skeleton /> : showLoadError ? <Alert /> : <MembersTable users={workspace?.members ?? []} invitations={workspace?.pendingInvitations ?? []} />; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ someFlag }){ const { data: invitations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; const showLoadError = someFlag ? false : isError; return invitations.length === 0 ? (showLoadError ? loadError : <Empty />) : <>{loadError}<Table /></>; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isAdding }){ const { data: relations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const totalCount = relations.length; return <>{!isAdding && isError ? <Alert /> : totalCount === 0 ? <p>{t("tasksExtra:subtasks.empty")}</p> : null}</>; }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isInviteOpen, placeholderVisible }){ const { data: workspace, isLoading, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const showLoadError = isInviteOpen ? isError : isError; return !isError && (isLoading || (placeholderVisible && workspace)) ? <Skeleton /> : showLoadError ? <Alert /> : <MembersTable users={workspace?.members ?? []} invitations={workspace?.pendingInvitations ?? []} />; }',
      ),
      false,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isAdding }){ const { data: relations = [], isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const totalCount = relations.length; return <>{!isAdding && isError ? <Alert /> : !isAdding && totalCount === 0 ? <p>{t("tasksExtra:subtasks.empty")}</p> : null}</>; }',
      ),
      false,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ placeholderVisible }){ const { data: invitations = [], isLoading, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return isLoading || placeholderVisible ? <LoadingStatus visible={placeholderVisible} label={t("common:empty.loading")} /> : invitations.length === 0 ? (isError ? loadError : <Empty />) : <>{loadError}<Table /></>; }',
      ),
      false,
    );
  });

  it("short-circuits nullish JSX operands and treats LoadingStatus inside zero-row branches as loading", () => {
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ isInviteOpen }){ const { data: workspace, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return (isInviteOpen ? <MembersTable users={workspace?.members ?? []} /> : null) ?? (isError ? <Alert /> : <MembersTable users={workspace?.members ?? []} />); }',
      ),
      true,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView(){ const { data: workspace, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); return (isError ? <Alert /> : null) ?? <MembersTable users={workspace?.members ?? []} />; }',
      ),
      false,
    );
    assert.equal(
      flagsL5(
        'import { useQuery } from "@tanstack/react-query"; function QueryView({ placeholderVisible }){ const { data: invitations = [], isLoading, isError } = useQuery({ queryKey: ["x"], queryFn: getItems }); const loadError = isError ? <Alert /> : null; return invitations.length === 0 ? (isLoading || placeholderVisible ? <LoadingStatus visible={placeholderVisible} label={t("common:empty.loading")}><Skeleton /></LoadingStatus> : isError ? loadError : <Empty />) : isLoading || placeholderVisible ? <LoadingStatus visible={placeholderVisible} label={t("common:empty.loading")}><Skeleton /></LoadingStatus> : <Table scrollLabel="Invitations" />; }',
      ),
      false,
    );
  });
});

describe("check:ui — checkLayoutAgainstBaseline", () => {
  const empty = { L1: {}, L2: {}, L3: {}, L4: {}, L5: {}, L6: {} };

  it("passes an exact baseline count", () => {
    const result = checkLayoutAgainstBaseline(
      { ...empty, L4: { "apps/web/src/a.tsx": 2 } },
      { ...empty, L4: { "apps/web/src/a.tsx": 2 } },
    );
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.notices, []);
  });

  it("passes a count below baseline and emits a shrink notice", () => {
    const result = checkLayoutAgainstBaseline(
      { ...empty, L4: { "apps/web/src/a.tsx": 1 } },
      { ...empty, L4: { "apps/web/src/a.tsx": 2 } },
    );
    assert.deepEqual(result.failures, []);
    assert.equal(result.notices.length, 1);
  });

  it("fails a count above baseline", () => {
    const over = checkLayoutAgainstBaseline(
      { ...empty, L4: { "apps/web/src/a.tsx": 3 } },
      { ...empty, L4: { "apps/web/src/a.tsx": 2 } },
    );
    assert.equal(over.failures.length, 1);
    assert.equal(over.failures[0].actual, 3);
  });

  it("fails a file absent from the baseline as a new violation", () => {
    const result = checkLayoutAgainstBaseline(
      { ...empty, L4: { "apps/web/src/new.tsx": 1 } },
      empty,
    );
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].baseline, 0);
  });
});

describe("check:ui — checkLayoutBaselineRatchet", () => {
  const empty = { L1: {}, L2: {}, L3: {}, L4: {}, L5: {}, L6: {} };

  it("fails when a branch raises a baseline to match equally raised actual violations", () => {
    const actual = { ...empty, L4: { "apps/web/src/a.tsx": 2 } };
    const currentBaseline = { ...empty, L4: { "apps/web/src/a.tsx": 2 } };
    const baseBaseline = { ...empty, L4: { "apps/web/src/a.tsx": 1 } };
    assert.deepEqual(
      checkLayoutAgainstBaseline(actual, currentBaseline).failures,
      [],
    );
    const ratchet = checkLayoutBaselineRatchet(currentBaseline, baseBaseline);
    assert.equal(ratchet.failures.length, 1);
    assert.equal(ratchet.failures[0].current, 2);
    assert.equal(ratchet.failures[0].base, 1);
  });

  it("fails a newly added baseline file whose base count is zero", () => {
    const ratchet = checkLayoutBaselineRatchet(
      { ...empty, L2: { "apps/web/src/new.tsx": 1 } },
      empty,
    );
    assert.equal(ratchet.failures.length, 1);
    assert.equal(ratchet.failures[0].base, 0);
  });

  it("passes equal or shrunken allowances", () => {
    const baseBaseline = { ...empty, L4: { "apps/web/src/a.tsx": 2 } };
    assert.deepEqual(
      checkLayoutBaselineRatchet(
        { ...empty, L4: { "apps/web/src/a.tsx": 2 } },
        baseBaseline,
      ).failures,
      [],
    );
    const shrunken = checkLayoutBaselineRatchet(
      { ...empty, L4: { "apps/web/src/a.tsx": 1 } },
      baseBaseline,
    );
    assert.deepEqual(shrunken.failures, []);
    assert.equal(shrunken.notices.length, 1);
  });
});

describe("check:ui — responsive utility stripping", () => {
  it("strips responsive, state, important, and bracketed arbitrary variants", () => {
    assert.equal(stripTailwindVariants("md:h-full"), "h-full");
    assert.equal(
      stripTailwindVariants("sm:overflow-x-auto"),
      "overflow-x-auto",
    );
    assert.equal(stripTailwindVariants("max-lg:h-screen"), "h-screen");
    assert.equal(
      stripTailwindVariants("[&>div]:overflow-y-auto"),
      "overflow-y-auto",
    );
    assert.equal(stripTailwindVariants("md:!h-full"), "h-full");
    assert.equal(stripTailwindVariants("md:h-full!"), "h-full");
    assert.equal(stripTailwindVariants("!md:h-full"), "h-full");
    assert.equal(
      stripTailwindVariants("[&>div]:overflow-y-auto!"),
      "overflow-y-auto",
    );
    assert.equal(
      stripTailwindVariants("supports-[display:grid]:h-full"),
      "h-full",
    );
  });

  it("finds trailing important utilities in L1 and L3 classes", () => {
    assert.deepEqual(
      layoutViolationsIn(
        '<div className="md:h-full! md:overflow-y-auto!" />',
        "apps/web/src/components/example.tsx",
      ).map(({ rule }) => rule),
      ["L1"],
    );
    assert.deepEqual(
      layoutViolationsIn(
        '<div className="sm:overflow-x-auto!"><Table scrollLabel="Items" /></div>',
        "apps/web/src/components/example.tsx",
      ).map(({ rule }) => rule),
      ["L3"],
    );
  });
});

describe("check:ui — portal utility scan helpers", () => {
  it("parses portal.css source exclusions relative to apps/web/src", () => {
    const css = [
      '@import "./index.css";',
      '@source not "./routes/agent";',
      '@source not "./components/app-sidebar.tsx";',
      '@source not "../../../packages/ui/src/components/split-view.tsx";',
    ].join("\n");
    assert.deepEqual(parsePortalSourceExclusions(css), [
      "apps/web/src/components/app-sidebar.tsx",
      "apps/web/src/routes/agent",
      "packages/ui/src/components/split-view.tsx",
    ]);
  });

  it("computes total, added samples, and removed count for the advisory delta", () => {
    const delta = portalUtilityTokenDelta(
      new Set(["flex", "grid", "overflow-y-auto"]),
      new Set(["flex", "h-screen", "min-h-screen"]),
    );
    assert.equal(delta.total, 3);
    assert.deepEqual(delta.added, ["grid", "overflow-y-auto"]);
    assert.equal(delta.removedCount, 2);
  });

  it("reports tokens leaving or entering when portal.css exclusions change", () => {
    const tokens = new Map([
      ["apps/web/src/components/example.tsx", new Set(["grid", "gap-4"])],
    ]);
    const base = '@import "./index.css";';
    const excluded = `${base}\n@source not "./components/example.tsx";`;
    assert.deepEqual(
      portalUtilityTokenDeltaForExclusions(base, excluded, tokens),
      { total: 0, added: [], removedCount: 2 },
    );
    assert.deepEqual(
      portalUtilityTokenDeltaForExclusions(excluded, base, tokens),
      { total: 2, added: ["gap-4", "grid"], removedCount: 0 },
    );
  });

  it("reads the base revision's own portal.css exclusions from git", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "check-ui-portal-git-"));
    try {
      const git = (...args) =>
        execFileSync("git", args, {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.test",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.test",
          },
          stdio: "pipe",
        });
      mkdirSync(path.join(dir, "apps/web/src/components"), { recursive: true });
      writeFileSync(
        path.join(dir, "apps/web/src/portal.css"),
        '@import "./index.css";\n',
      );
      writeFileSync(
        path.join(dir, "apps/web/src/components/example.tsx"),
        'export const Example = () => <div className="grid gap-4" />;\n',
      );
      git("init");
      git("add", ".");
      git("commit", "--no-gpg-sign", "-m", "base without exclusion");

      // Passing candidate exclusions that exclude example.tsx must NOT erase example.tsx
      // from the base revision's own token set.
      const baseWithCandidateExclusion = portalUtilityTokensAtBaseRef(
        "HEAD",
        ["apps/web/src/components/example.tsx"],
        new Map(),
        dir,
      );
      assert.deepEqual([...baseWithCandidateExclusion].sort(), [
        "gap-4",
        "grid",
      ]);

      writeFileSync(
        path.join(dir, "apps/web/src/portal.css"),
        '@import "./index.css";\n@source not "./components/example.tsx";\n',
      );
      git("add", "apps/web/src/portal.css");
      git("commit", "--no-gpg-sign", "-m", "base with exclusion");

      // Passing empty candidate exclusions must NOT pull the excluded base file into base.
      const baseWithBaseExclusion = portalUtilityTokensAtBaseRef(
        "HEAD",
        [],
        new Map(),
        dir,
      );
      assert.deepEqual([...baseWithBaseExclusion].sort(), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
