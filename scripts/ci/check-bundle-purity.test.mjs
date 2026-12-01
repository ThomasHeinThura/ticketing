import assert from "node:assert/strict";
import test from "node:test";
import {
  findPortalModuleViolations,
  findPortalSourceViolations,
} from "./check-bundle-purity.mjs";

test("G12 follows both static and dynamic chunks from the portal entry", () => {
  const graph = {
    version: 1,
    chunks: [
      {
        file: "assets/portal.js",
        isEntry: true,
        imports: ["assets/shared.js"],
        dynamicImports: ["assets/lazy.js"],
        modules: ["src/main.portal.tsx"],
      },
      {
        file: "assets/shared.js",
        imports: [],
        dynamicImports: [],
        modules: ["packages/ui/src/alert.tsx"],
      },
      {
        file: "assets/lazy.js",
        imports: ["assets/nested.js"],
        dynamicImports: [],
        modules: ["src/routes/portal/index.tsx"],
      },
      {
        file: "assets/nested.js",
        imports: [],
        dynamicImports: [],
        modules: ["src/routes/portal/__root.tsx"],
      },
      {
        file: "assets/unreachable.js",
        imports: [],
        dynamicImports: [],
        modules: ["src/routes/agent/work.tsx"],
      },
    ],
  };
  assert.deepEqual(findPortalModuleViolations(graph), []);
});

test("G12 RED PROBE: an agent route hidden in a transitive dynamic chunk fails", () => {
  const graph = {
    version: 1,
    chunks: [
      {
        file: "assets/portal.js",
        isEntry: true,
        imports: [],
        dynamicImports: ["assets/lazy.js"],
        modules: ["src/main.portal.tsx"],
      },
      {
        file: "assets/lazy.js",
        imports: ["assets/nested.js"],
        dynamicImports: [],
        modules: ["src/routes/portal/index.tsx"],
      },
      {
        file: "assets/nested.js",
        imports: [],
        dynamicImports: [],
        modules: ["src/routes/agent/projects/$key.tsx?tsr-split=component"],
      },
    ],
  };
  assert.deepEqual(findPortalModuleViolations(graph), [
    {
      file: "assets/nested.js",
      module: "src/routes/agent/projects/$key.tsx?tsr-split=component",
    },
  ]);
});

test("G12 fails closed when graph metadata omits a referenced dynamic chunk", () => {
  assert.throws(
    () =>
      findPortalModuleViolations({
        version: 1,
        chunks: [
          {
            file: "assets/portal.js",
            isEntry: true,
            imports: [],
            dynamicImports: ["assets/missing.js"],
            modules: [],
          },
        ],
      }),
    /references missing chunk/,
  );
});

test("G12 RED PROBE: an agent work-item component or fetcher in the portal graph fails", () => {
  const graph = {
    version: 1,
    chunks: [
      {
        file: "assets/portal.js",
        isEntry: true,
        imports: [],
        dynamicImports: ["assets/work.js"],
        modules: ["src/main.portal.tsx"],
      },
      {
        file: "assets/work.js",
        imports: [],
        dynamicImports: [],
        modules: [
          "src/components/portal/projects/portal-work-tab.tsx",
          "src/components/work-item/work-item-detail.tsx",
          "src/fetchers/work-item/get-work-item.ts",
          "src/fetchers/portal/projects.ts",
          "src/fetchers/intake.ts",
        ],
      },
    ],
  };
  assert.deepEqual(
    findPortalModuleViolations(graph).map(({ module }) => module),
    [
      "src/components/work-item/work-item-detail.tsx",
      "src/fetchers/work-item/get-work-item.ts",
    ],
  );
});

test("G12 source guard flags aliased, relative and dynamic imports of agent modules", () => {
  const files = [
    {
      path: "apps/web/src/components/portal/projects/a.tsx",
      text: [
        'import { WorkItemDetail } from "@/components/work-item/work-item-detail";',
        'import { getWorkItem } from "@/fetchers/work-item/get-work-item";',
        'import { x } from "../../work-item/work-item-card";',
        'const lazy = () => import("@/components/work-item/work-item-table");',
      ].join("\n"),
    },
    {
      path: "apps/web/src/routes/portal/projects.tsx",
      text: 'import { getProject } from "@/fetchers/project/get-project";',
    },
  ];
  assert.deepEqual(
    findPortalSourceViolations(files).map(({ module }) => module),
    [
      "@/components/work-item/work-item-detail",
      "@/fetchers/work-item/get-work-item",
      "../../work-item/work-item-card",
      "@/components/work-item/work-item-table",
      "@/fetchers/project/get-project",
    ],
  );
});

test("G12 source guard accepts the portal's own components and fetchers", () => {
  const files = [
    {
      path: "apps/web/src/components/portal/projects/portal-work-tab.tsx",
      text: [
        'import { PortalCaseTable } from "../cases/portal-case-table";',
        'import { getPortalWorkList } from "@/fetchers/portal/projects";',
        'import { ColumnShell } from "@/components/kanban-board/column/column-shell";',
        'import { getIntake } from "@/fetchers/intake";',
      ].join("\n"),
    },
  ];
  assert.deepEqual(findPortalSourceViolations(files), []);
});
