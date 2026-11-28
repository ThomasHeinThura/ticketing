import { describe, expect, it } from "vitest";
import {
  collectRowPaintAssets,
  findDeferredNamespaceUsers,
  referencedNamespaces,
} from "../../../vite/i18n-namespace-groups";

const KNOWN = ["common", "navigation", "workItems", "settings", "tasks"];

describe("referencedNamespaces", () => {
  it("finds every way a source file names a namespace", () => {
    const source = `
      t("settings:profile.title");
      i18n.t('tasks:status.open');
      const key = \`navigation:page.home\`;
      const table = { label: "workItems:list.heading" };
      useTranslation("tasks");
      useTranslation(["common", "settings"]);
      i18n.t("title", { ns: "settings" });
      other("notANamespace:foo.bar");
      const url = "http://example.com:8080/path";
    `;
    expect([...referencedNamespaces(source, KNOWN)].sort()).toEqual([
      "common",
      "navigation",
      "settings",
      "tasks",
      "workItems",
    ]);
  });

  it("ignores text that only looks like a key", () => {
    expect(
      referencedNamespaces('const a = "note: remember this.";', KNOWN).size,
    ).toBe(0);
  });
});

describe("findDeferredNamespaceUsers", () => {
  const slim = ["common", "navigation", "workItems"];

  it("passes when first-paint modules use only first-paint namespaces", () => {
    const modules = new Map([
      ["/src/a.tsx", 't("workItems:list.heading"); useTranslation("common");'],
    ]);
    expect(findDeferredNamespaceUsers(modules, KNOWN, { slim })).toEqual([]);
  });

  it("flags a first-paint module that uses a deferred namespace, in any form", () => {
    for (const source of [
      't("settings:profile.title")',
      'useTranslation("settings")',
      'useTranslation(["common", "tasks"])',
      'i18n.t("x", { ns: "settings" })',
    ]) {
      const modules = new Map([["/src/components/panel.tsx", source]]);
      const violations = findDeferredNamespaceUsers(modules, KNOWN, { slim });
      expect(violations, source).toHaveLength(1);
      expect(violations[0].file).toBe("/src/components/panel.tsx");
    }
  });

  it("flags a module that loses its first-paint namespace", () => {
    const modules = new Map([["/src/a.tsx", 't("workItems:list.heading")']]);
    expect(
      findDeferredNamespaceUsers(modules, KNOWN, { slim: ["common"] }),
    ).toEqual([{ file: "/src/a.tsx", namespace: "workItems" }]);
  });

  it("accepts only the namespaces an allowlist entry names", () => {
    const modules = new Map([
      ["/src/components/panel.tsx", 't("settings:a.b"); t("tasks:c.d");'],
    ]);
    expect(
      findDeferredNamespaceUsers(modules, KNOWN, {
        slim,
        allowed: { "components/panel.tsx": { settings: ["a.b"] } },
      }),
    ).toEqual([{ file: "/src/components/panel.tsx", namespace: "tasks" }]);
  });

  it("flags another key of an allowlisted namespace in the same file", () => {
    const allowed = { "components/panel.tsx": { settings: ["a.b"] } };
    const file = "/src/components/panel.tsx";
    for (const [source, key] of [
      ['t("settings:a.b"); t("settings:a.c");', "settings:a.c"],
      ['t("settings:a.b"); t(`settings:a.$' + "{kind}`);", "settings:a.*"],
      [
        'const { t } = useTranslation("settings"); t("a.b"); t("x.y");',
        "settings:x.y",
      ],
      ['t("settings:a.b"); t("settings:a.b-c");', "settings:a.b-c"],
      [
        'useTranslation("settings"); useTranslation("common"); t("a.b"); t("x.y");',
        "settings:x.y",
      ],
      [
        'const { t } = useTranslation("settings"); t("a.b"); t("a.b-c");',
        "settings:a.b-c",
      ],
    ]) {
      expect(
        findDeferredNamespaceUsers(new Map([[file, source]]), KNOWN, {
          slim,
          allowed,
        }),
        source,
      ).toEqual([{ file, namespace: "settings", key }]);
    }
  });

  it("accepts exactly the listed keys, including template holes", () => {
    const file = "/src/components/panel.tsx";
    const source =
      'const { t } = useTranslation("settings"); t("a.b"); t(`k.$' +
      '{kind}`); t("common:x.y");';
    expect(
      findDeferredNamespaceUsers(new Map([[file, source]]), KNOWN, {
        slim,
        allowed: { "components/panel.tsx": { settings: ["a.b", "k.*"] } },
      }),
    ).toEqual([]);
  });
});

it("rejects deferred labels in the row module one lazy hop beyond the list", () => {
  const chunks = new Map([
    [
      "list.js",
      {
        modules: ["/src/components/work-item/work-item-kaneo-list.tsx"],
        imports: [],
        dynamicImports: ["inline.js"],
      },
    ],
    [
      "inline.js",
      {
        modules: ["/src/components/work-item/work-item-inline-fields.tsx"],
        imports: ["helpers.js"],
        dynamicImports: [],
      },
    ],
    ["helpers.js", { modules: [], imports: [], dynamicImports: [] }],
  ]);
  const assets = collectRowPaintAssets(chunks);
  expect(assets).toContain("inline.js");
  expect(assets).toContain("helpers.js");
  const sources = new Map(
    [...assets].map((file) => [
      file,
      file === "inline.js" ? 't("workItemExtras:detail.unassigned")' : "",
    ]),
  );
  expect(
    findDeferredNamespaceUsers(sources, [...KNOWN, "workItemExtras"], {
      slim: ["common", "workItems"],
    }),
  ).toEqual([{ file: "inline.js", namespace: "workItemExtras" }]);
});
