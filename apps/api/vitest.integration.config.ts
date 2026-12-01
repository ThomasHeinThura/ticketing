import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "../../tests/api-integration/**/*.test.ts",
      "scripts/seed-postgres.test.ts",
    ],
    // Runs once, in the main process, before setupFiles/workers -- see that
    // file for why this is the right place to start a CI-only Testcontainers
    // Postgres (#10).
    globalSetup: ["../../tests/api-integration/global-setup.ts"],
    setupFiles: ["../../tests/api-integration/setup.ts"],
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    hookTimeout: 60_000,
    testTimeout: 60_000,
    coverage: {
      enabled: false,
    },
  },
  esbuild: {
    target: "node18",
  },
  resolve: {
    alias: [
      {
        find: /^@taskdesk\/email$/,
        replacement: resolve(
          __dirname,
          "../../tests/api-integration/mocks/email.ts",
        ),
      },
      // `tests/api-integration/helpers/fixtures.ts` lives in `tests/`,
      // outside any package, same as `tests/permissions/` -- see that
      // suite's own `vitest.permissions.config.ts` alias for why this
      // points at source rather than relying on plain node_modules
      // resolution (which would only work by accident of apps/api's own
      // dependency graph, not because anything in `tests/` actually
      // depends on this package).
      // The remote MCP registrar is a workspace package; tests run its source, not a stale `dist`.
      {
        find: "@taskdesk/mcp/registrar",
        replacement: resolve(__dirname, "../../packages/mcp/src/registrar.ts"),
      },
      {
        find: "@taskdesk/permissions",
        replacement: resolve(
          __dirname,
          "../../packages/permissions/src/index.ts",
        ),
      },
      // Same reasoning as `@taskdesk/permissions` above: `tests/api-integration/`
      // lives outside any package, so plain node_modules resolution only works by
      // accident of `apps/api`'s own dependency graph. `audit-log.test.ts` (issue #37)
      // imports `@taskdesk/domain` directly to independently recompute `row_hash`.
      {
        find: "@taskdesk/domain/webhook-secret-rotation",
        replacement: resolve(
          __dirname,
          "../../packages/domain/src/webhook-secret-rotation.ts",
        ),
      },
      {
        find: /^@taskdesk\/domain$/,
        replacement: resolve(__dirname, "../../packages/domain/src/index.ts"),
      },
    ],
  },
});
