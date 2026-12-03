import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { stdin as input, stdout as output } from "node:process";
import { validateApiUrl } from "../utils/normalize-base-url.js";
import { type McpServerEntry, mergeMcpServerEntry } from "./merge-config.js";
import { resolvePackageEntryPath } from "./resolve-entry.js";
import {
  INSTALL_TARGETS,
  type InstallTargetId,
  resolveTargetConfigPath,
  validateCustomConfigPathInput,
} from "./targets.js";
import {
  promptApiUrl,
  promptConfirmOverwrite,
  promptCustomConfigPath,
  promptTargetSelect,
} from "./wizard.js";

/**
 * Setup guidance printed when registering `@taskdesk/mcp` (`MC-12`, `MC-13`):
 * explains bearer authority clamping, recommends a dedicated read-only key
 * per client, and avoids writing secrets to disk during setup.
 */
export function formatAuthSetupGuidance(): string {
  return [
    "Authentication setup (TASKDESK_API_KEY):",
    '  1. In TaskDesk, open Account -> Developer -> API keys and enable "Use with an AI agent".',
    "  2. Create a dedicated read-only key per MCP client (recommended; opt into writes only when needed).",
    "  3. Treat TASKDESK_API_KEY as a bearer credential with your owner's (clamped) authority; setup never writes the secret to disk.",
    '  4. Add "TASKDESK_API_KEY": "tdk_..." to the generated entry\'s "env" object (or export it in your environment).',
  ].join("\n");
}

export type InstallRuntimeDeps = {
  isTTY?: boolean;
  env?: {
    TASKDESK_API_URL?: string | undefined;
  };
  promptTargetSelect?: typeof promptTargetSelect;
  promptCustomConfigPath?: typeof promptCustomConfigPath;
  promptApiUrl?: typeof promptApiUrl;
  promptConfirmOverwrite?: typeof promptConfirmOverwrite;
  log?: (message: string) => void;
  error?: (message: string) => void;
};

/** True if `v` looks like a CLI flag (`--long` or single-letter `-y`), not a value like `-my-server`. */
function isFlagLikeToken(v: string): boolean {
  if (v.startsWith("--")) {
    return true;
  }
  return /^-[A-Za-z]$/.test(v);
}

export type ParsedInstallArgs = {
  target?: string;
  output?: string;
  name: string;
  yes: boolean;
  apiUrl?: string;
  projectDir: string;
  help: boolean;
};

export function parseInstallArgs(argv: string[]): ParsedInstallArgs {
  let target: string | undefined;
  let output: string | undefined;
  let name = "taskdesk";
  let yes = false;
  let apiUrl: string | undefined;
  let projectDir = process.cwd();
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) {
      continue;
    }
    if (a === "-h" || a === "--help") {
      help = true;
      continue;
    }
    if (a === "-y" || a === "--yes") {
      yes = true;
      continue;
    }
    if (a === "--target") {
      const v = argv[i + 1];
      if (!v || isFlagLikeToken(v)) {
        throw new Error("--target requires a value");
      }
      target = v;
      i++;
      continue;
    }
    if (a.startsWith("--target=")) {
      target = a.slice("--target=".length);
      continue;
    }
    if (a === "--output") {
      const v = argv[i + 1];
      if (!v || isFlagLikeToken(v)) {
        throw new Error("--output requires a value");
      }
      output = v;
      i++;
      continue;
    }
    if (a.startsWith("--output=")) {
      output = a.slice("--output=".length);
      continue;
    }
    if (a === "--name") {
      const v = argv[i + 1];
      if (!v || isFlagLikeToken(v)) {
        throw new Error("--name requires a value");
      }
      name = v;
      i++;
      continue;
    }
    if (a.startsWith("--name=")) {
      name = a.slice("--name=".length);
      continue;
    }
    if (a === "--api-url") {
      const v = argv[i + 1];
      if (!v || isFlagLikeToken(v)) {
        throw new Error("--api-url requires a value");
      }
      apiUrl = v;
      i++;
      continue;
    }
    if (a.startsWith("--api-url=")) {
      apiUrl = a.slice("--api-url=".length);
      continue;
    }
    if (a === "--project-dir") {
      const v = argv[i + 1];
      if (!v || isFlagLikeToken(v)) {
        throw new Error("--project-dir requires a value");
      }
      projectDir = v;
      i++;
      continue;
    }
    if (a.startsWith("--project-dir=")) {
      projectDir = a.slice("--project-dir=".length);
      continue;
    }
    throw new Error(`Unknown option: ${a}`);
  }

  return { target, output, name, yes, apiUrl, projectDir, help };
}

function hasExistingServerEntry(
  jsonText: string | null,
  serverName: string,
): boolean {
  if (!jsonText) {
    return false;
  }
  try {
    const root = JSON.parse(jsonText) as unknown;
    if (!root || typeof root !== "object" || Array.isArray(root)) {
      return false;
    }
    const m = (root as { mcpServers?: unknown }).mcpServers;
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      return false;
    }
    return Object.hasOwn(m as object, serverName);
  } catch {
    return false;
  }
}

const VALID_TARGETS: readonly InstallTargetId[] = INSTALL_TARGETS.map(
  (t) => t.id,
);

function isInstallTargetId(s: string): s is InstallTargetId {
  return (VALID_TARGETS as readonly string[]).includes(s);
}

export async function runInstall(
  argv: string[],
  deps: InstallRuntimeDeps = {},
): Promise<void> {
  const isTTY = deps.isTTY ?? Boolean(input.isTTY && output.isTTY);
  const env = deps.env ?? {
    TASKDESK_API_URL: process.env.TASKDESK_API_URL,
  };
  const askTargets = deps.promptTargetSelect ?? promptTargetSelect;
  const askCustomPath = deps.promptCustomConfigPath ?? promptCustomConfigPath;
  const askApiUrl = deps.promptApiUrl ?? promptApiUrl;
  const askOverwrite = deps.promptConfirmOverwrite ?? promptConfirmOverwrite;
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;

  let parsed: ParsedInstallArgs;
  try {
    parsed = parseInstallArgs(argv);
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    printInstallHelp();
    process.exitCode = 1;
    return;
  }

  if (parsed.help) {
    printInstallHelp();
    return;
  }

  if (parsed.target !== undefined && !isInstallTargetId(parsed.target)) {
    error(`Invalid --target. Use one of: ${VALID_TARGETS.join(", ")}`);
    process.exitCode = 1;
    return;
  }

  if (!parsed.name.trim()) {
    error("--name must be a non-empty string.");
    process.exitCode = 1;
    return;
  }

  let validatedApiUrl: string | undefined;
  const explicitUrl = parsed.apiUrl ?? env.TASKDESK_API_URL;
  if (explicitUrl !== undefined && explicitUrl.trim().length > 0) {
    try {
      validatedApiUrl = validateApiUrl(explicitUrl);
    } catch (e) {
      error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
      return;
    }
  } else if (parsed.apiUrl !== undefined) {
    error("--api-url must not be empty.");
    process.exitCode = 1;
    return;
  }

  let targetIds = parsed.target
    ? [parsed.target as InstallTargetId]
    : undefined;
  const interactive = isTTY && !parsed.yes;
  const needsTargetPrompt = interactive && targetIds === undefined;

  if (needsTargetPrompt) {
    targetIds = await askTargets();
  } else if (targetIds === undefined) {
    error(
      "Non-interactive mode: specify --target (e.g. --target cursor-user) and use -y to confirm.",
    );
    printInstallHelp();
    process.exitCode = 1;
    return;
  }

  let customPath = parsed.output?.trim();
  if (targetIds.includes("custom")) {
    if (!customPath) {
      if (isTTY) {
        customPath = await askCustomPath();
      } else {
        error("Custom target requires --output <path>");
        process.exitCode = 1;
        return;
      }
    } else {
      const validation = validateCustomConfigPathInput(customPath);
      if (!validation.ok) {
        error(`Invalid --output: ${validation.message}`);
        process.exitCode = 1;
        return;
      }
      customPath = validation.path;
    }
  }

  if (validatedApiUrl === undefined) {
    if (interactive) {
      validatedApiUrl = await askApiUrl();
    } else {
      error(
        "Non-interactive mode requires --api-url <url> (or TASKDESK_API_URL).",
      );
      process.exitCode = 1;
      return;
    }
  }

  const entryPath = resolvePackageEntryPath();
  const entryEnv = { TASKDESK_API_URL: validatedApiUrl };

  const serverConfig: McpServerEntry = {
    command: process.execPath,
    args: [entryPath],
    ...(entryEnv ? { env: entryEnv } : {}),
  };

  const writtenPaths: string[] = [];
  const pending: Array<{ configPath: string; existingText: string | null }> =
    [];

  for (const targetId of targetIds) {
    const configPath = resolveTargetConfigPath(targetId, {
      cwd: parsed.projectDir,
      customPath,
    });

    let existingText: string | null = null;
    try {
      existingText = await readFile(configPath, "utf8");
    } catch (err: unknown) {
      const code =
        err &&
        typeof err === "object" &&
        "code" in err &&
        typeof (err as NodeJS.ErrnoException).code === "string"
          ? (err as NodeJS.ErrnoException).code
          : undefined;
      if (code === "ENOENT") {
        existingText = null;
      } else {
        throw err;
      }
    }

    const already = hasExistingServerEntry(existingText, parsed.name);

    if (already && !parsed.yes) {
      if (isTTY) {
        const ok = await askOverwrite(parsed.name, configPath);
        if (!ok) {
          log(`Skipped:\n  ${configPath}`);
          continue;
        }
      } else {
        error(`Entry "${parsed.name}" already exists. Pass -y to overwrite.`);
        process.exitCode = 1;
        return;
      }
    }

    pending.push({ configPath, existingText });
  }

  const mergedWrites: Array<{ configPath: string; merged: string }> = [];
  for (const p of pending) {
    let merged: string;
    try {
      merged = mergeMcpServerEntry(p.existingText, parsed.name, serverConfig);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      error(
        `Cannot update config at ${p.configPath}: ${message}${stack ? `\n${stack}` : ""}`,
      );
      process.exitCode = 1;
      return;
    }
    mergedWrites.push({ configPath: p.configPath, merged });
  }

  for (const w of mergedWrites) {
    await mkdir(dirname(w.configPath), { recursive: true });
    await writeFile(w.configPath, w.merged, { encoding: "utf8", mode: 0o600 });
    try {
      await chmod(w.configPath, 0o600);
    } catch {
      /* ignore chmod failures on some FS */
    }
    writtenPaths.push(w.configPath);
  }

  if (writtenPaths.length === 0) {
    log("No config files were updated.");
    return;
  }

  log(`Wrote MCP server "${parsed.name}" to:`);
  for (const configPath of writtenPaths) {
    log(`  ${configPath}`);
  }
  log(`\n${formatAuthSetupGuidance()}`);
  log("\nRestart your MCP client (or reload the window) if needed.");
}

function printInstallHelp(): void {
  console.log(`taskdesk-mcp setup / install: register TaskDesk in an MCP client config

Usage:
  taskdesk-mcp setup [options]
  taskdesk-mcp install [options]

Without options, runs interactively (URL, target client / custom path, and key guidance).

Options:
  --target <id>       ${VALID_TARGETS.join(" | ")}
  --output <path>     Required for --target custom (absolute path to JSON file)
  --project-dir <dir> Base directory for cursor-project (default: current dir)
  --name <string>     MCP server key under mcpServers (default: taskdesk)
  --api-url <url>     Set TASKDESK_API_URL (https:// required for remote hosts; http:// allowed for local loopback)
  -y, --yes           Overwrite existing entry without prompting
  -h, --help          Show this help

Examples:
  npm install -g @taskdesk/mcp
  taskdesk-mcp setup

  taskdesk-mcp setup --target cursor-user --api-url https://ticket.example.com -y
  taskdesk-mcp install --target custom --output /path/to/mcp.json --api-url https://ticket.example.com -y
`);
}
