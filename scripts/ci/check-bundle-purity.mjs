#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const PORTAL_ROOT = path.join(ROOT, "apps/web/dist/portal");

function normalizedModuleId(value) {
  return value.replaceAll("\\", "/").split("?")[0];
}

/**
 * Modules the customer portal must never reach: the agent app's routes and God Mode, the agent
 * work-item components and the agent data fetchers. They carry assignee, internal comments and
 * activity that no customer DTO may show (portal redesign, 29 Nov 2026). Portal-safe fetchers
 * (`fetchers/portal/`, `fetchers/intake`, `fetchers/kb/portal`, ...) are not listed.
 */
const AGENT_FETCHER_DIRS = [
  "activity",
  "agile",
  "column",
  "comment",
  "label",
  "project",
  "work-item",
  "workspace",
];
export const FORBIDDEN_PORTAL_MODULES = [
  /(?:^|\/)routes\/agent\//u,
  /(?:^|\/)components\/god-mode\//u,
  /(?:^|\/)components\/work-item\//u,
  new RegExp(
    `(?:^|/)fetchers/(?:${AGENT_FETCHER_DIRS.join("|")})(?:/|\\.|$)`,
    "u",
  ),
];

function isForbiddenPortalModule(id) {
  return FORBIDDEN_PORTAL_MODULES.some((pattern) => pattern.test(id));
}

/**
 * Source-level twin of the module-graph check, so a forbidden import fails before a build: every
 * import in a portal route or portal component file is resolved to a path and tested against the
 * same patterns. `files` are `{ path, text }` with `path` relative to the repository root.
 */
export function findPortalSourceViolations(files) {
  const specifier =
    /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/gu;
  const violations = [];
  for (const { path: file, text } of files) {
    for (const match of text.matchAll(specifier)) {
      const raw = match[1];
      const resolved = raw.startsWith(".")
        ? path.posix.join(path.posix.dirname(file), raw)
        : raw.replace(/^@\//u, "apps/web/src/");
      if (isForbiddenPortalModule(resolved))
        violations.push({ file, module: raw });
    }
  }
  return violations;
}

async function portalSourceFiles(root) {
  const files = [];
  const walk = async (dir) => {
    for (const entry of await readdir(path.join(root, dir), {
      withFileTypes: true,
    })) {
      const child = `${dir}/${entry.name}`;
      if (entry.isDirectory()) await walk(child);
      else if (
        /\.(?:ts|tsx)$/u.test(entry.name) &&
        !/\.(?:test|spec)\.(?:ts|tsx)$/u.test(entry.name)
      )
        files.push({
          path: child,
          text: await readFile(path.join(root, child), "utf8"),
        });
    }
  };
  for (const dir of [
    "apps/web/src/routes/portal",
    "apps/web/src/components/portal",
  ])
    await walk(dir);
  return files;
}

export function findPortalModuleViolations(graph) {
  if (graph?.version !== 1 || !Array.isArray(graph.chunks))
    throw new Error("Portal module graph metadata is missing or unsupported.");
  const byFile = new Map(graph.chunks.map((chunk) => [chunk.file, chunk]));
  const entries = graph.chunks.filter((chunk) => chunk.isEntry);
  // The plugin metadata deliberately does not infer entry status. The HTML entry
  // is the only JS entry reachable from the portal root, so use the manifest's
  // `index.html` record to identify it in the caller and pass its output file.
  const visited = new Set();
  const visit = (file) => {
    if (visited.has(file)) return;
    const chunk = byFile.get(file);
    if (!chunk)
      throw new Error(`Portal module graph references missing chunk ${file}.`);
    visited.add(file);
    for (const imported of [
      ...(chunk.imports ?? []),
      ...(chunk.dynamicImports ?? []),
    ])
      visit(imported);
  };
  if (entries.length !== 1)
    throw new Error(
      "Portal module graph must contain exactly one manifest-declared entry.",
    );
  visit(entries[0].file);
  const violations = [];
  for (const file of visited) {
    const chunk = byFile.get(file);
    for (const rawId of chunk.modules ?? []) {
      const id = normalizedModuleId(rawId);
      if (isForbiddenPortalModule(id)) violations.push({ file, module: rawId });
    }
  }
  return violations;
}

export async function checkBundlePurity({
  graphPath = path.join(PORTAL_ROOT, ".vite/module-graph.json"),
  manifestPath = path.join(PORTAL_ROOT, ".vite/manifest.json"),
  sourceRoot = ROOT,
} = {}) {
  const sourceViolations = findPortalSourceViolations(
    await portalSourceFiles(sourceRoot),
  );
  if (sourceViolations.length)
    throw new Error(
      `G12 portal source imports forbidden agent modules: ${sourceViolations.map(({ file, module }) => `${file} -> ${module}`).join(", ")}`,
    );
  const [graph, manifest] = await Promise.all([
    readFile(graphPath, "utf8").then(JSON.parse),
    readFile(manifestPath, "utf8").then(JSON.parse),
  ]);
  const entry = manifest["index.html"];
  if (!entry?.isEntry || !entry.file)
    throw new Error("Portal Vite manifest is missing its index.html entry.");
  const graphEntry = graph.chunks.find((chunk) => chunk.file === entry.file);
  if (!graphEntry)
    throw new Error(
      `Portal graph is missing its manifest entry ${entry.file}.`,
    );
  graphEntry.isEntry = true;
  const violations = findPortalModuleViolations(graph);
  if (violations.length)
    throw new Error(
      `G12 portal graph contains forbidden agent modules: ${violations.map(({ module }) => module).join(", ")}`,
    );
  return graph.chunks.filter((chunk) => chunk.isEntry).length;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const count = await checkBundlePurity();
    console.log(
      `G12 portal bundle graph is clean (${count} entry, static and dynamic imports checked).`,
    );
  } catch (error) {
    console.error(
      `check:bundle-purity: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
