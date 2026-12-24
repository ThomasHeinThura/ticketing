import enUS from "@i18n/en-US.json";
import jaJP from "@i18n/ja-JP.json";
import { describe, expect, it } from "vitest";
import { generatedRouteMetadata } from "./generated-route-metadata";
import { routes } from "./routes";
import { settingsRegistry } from "./settings-registry";

describe("settings registry", () => {
  it("keeps every settings scope addressable through unique entries", () => {
    expect(
      Object.fromEntries(
        ["workspace", "instance", "account", "project"].map((scope) => [
          scope,
          settingsRegistry.filter((entry) => entry.scope === scope).length,
        ]),
      ),
    ).toEqual({ workspace: 21, instance: 17, account: 6, project: 8 });
    expect(new Set(settingsRegistry.map((entry) => entry.id)).size).toBe(
      settingsRegistry.length,
    );
  });

  it("groups workspace and instance routes without dropping their destinations", () => {
    expect(
      new Set(
        settingsRegistry
          .filter((entry) => entry.scope === "workspace")
          .map((entry) => entry.group),
      ),
    ).toEqual(
      new Set([
        "general",
        "people",
        "serviceDesk",
        "workflowAutomation",
        "timeCost",
      ]),
    );
    expect(
      new Set(
        settingsRegistry
          .filter((entry) => entry.scope === "instance")
          .map((entry) => entry.group),
      ),
    ).toEqual(new Set(["health", "instance", "identity", "integrations"]));
    expect(
      settingsRegistry.find((entry) => entry.id === "project-general")?.path,
    ).toBe("/dashboard/settings/projects/$projectId/general");
  });

  it("uses generated route paths and localized title keys for every destination", () => {
    const realPaths = new Set([
      ...Object.values(generatedRouteMetadata).flat(),
      ...Object.values(routes).map((route) => route.path),
    ]);
    for (const entry of settingsRegistry) {
      expect(realPaths, `${entry.id} route ${entry.path}`).toContain(
        entry.path,
      );
      const [namespace, ...parts] = entry.titleKey.split(":");
      const key = parts.join(":").split(".");
      const lookup = (root: unknown) => {
        let value = (root as Record<string, unknown>)[namespace];
        for (const part of key)
          value = (value as Record<string, unknown>)?.[part];
        return value;
      };
      expect(lookup(enUS), `${entry.id} English key ${entry.titleKey}`).toEqual(
        expect.any(String),
      );
      expect(
        lookup(jaJP),
        `${entry.id} Japanese key ${entry.titleKey}`,
      ).toEqual(expect.any(String));
      expect(
        (lookup(jaJP) as string)?.trim().length,
        `${entry.id} Japanese title`,
      ).toBeGreaterThan(0);
    }
  });
});
