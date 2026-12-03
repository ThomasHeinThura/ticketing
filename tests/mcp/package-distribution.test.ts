import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

type PackageJson = {
  name?: string;
  private?: boolean;
  bin?: Record<string, string>;
  publishConfig?: { access?: string };
};

function readPackageJson(dir: string): PackageJson {
  return JSON.parse(
    readFileSync(path.join(dir, "package.json"), "utf8"),
  ) as PackageJson;
}

describe("MC-11 npm package distribution and dependency-confusion guard", () => {
  it("MC-11: publishes only @taskdesk/mcp with the taskdesk-mcp binary while marking all other workspace packages private", () => {
    const mcpPkg = readPackageJson(path.join(ROOT, "packages", "mcp"));
    expect(mcpPkg.name).toBe("@taskdesk/mcp");
    expect(mcpPkg.private).not.toBe(true);
    expect(mcpPkg.bin).toEqual({ "taskdesk-mcp": "dist/index.js" });
    expect(mcpPkg.publishConfig?.access).toBe("public");

    const checkedPrivatePackages: string[] = [];
    for (const parent of ["packages", "apps"]) {
      for (const entry of readdirSync(path.join(ROOT, parent))) {
        if (parent === "packages" && entry === "mcp") continue;
        const pkgPath = path.join(ROOT, parent, entry);
        if (!existsSync(path.join(pkgPath, "package.json"))) continue;
        const pkg = readPackageJson(pkgPath);
        checkedPrivatePackages.push(pkg.name ?? `${parent}/${entry}`);
        expect(pkg.private, `${parent}/${entry} must be private`).toBe(true);
      }
    }

    expect(checkedPrivatePackages).toContain("@taskdesk/ui");
    expect(checkedPrivatePackages).toContain("@taskdesk/libs");
    expect(checkedPrivatePackages).toContain("@taskdesk/api");
    expect(checkedPrivatePackages).toContain("@taskdesk/web");
  });
});
