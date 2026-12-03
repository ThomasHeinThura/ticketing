import prompts from "prompts";
import { type McpUrlEnv, validateApiUrl } from "../utils/normalize-base-url.js";
import {
  INSTALL_TARGETS,
  type InstallTargetId,
  validateCustomConfigPathInput,
} from "./targets.js";

function onCancel(): never {
  console.log("\nCancelled.");
  process.exit(0);
}

export async function promptTargetSelect(): Promise<InstallTargetId[]> {
  const answer = await prompts(
    {
      type: "multiselect",
      name: "targets",
      message: "Where should TaskDesk register this MCP server?",
      choices: INSTALL_TARGETS.map((t) => ({
        title: t.label,
        description: t.description,
        value: t.id,
      })),
      hint: "- Space to select. Enter to confirm.",
      min: 1,
      instructions: false,
    },
    { onCancel },
  );

  if (
    answer.targets === undefined ||
    !Array.isArray(answer.targets) ||
    answer.targets.length === 0
  ) {
    onCancel();
  }

  return answer.targets as InstallTargetId[];
}

export async function promptCustomConfigPath(): Promise<string> {
  const answer = await prompts(
    {
      type: "text",
      name: "path",
      message: "Absolute path to the JSON config file (create or update):",
      validate: (v) => {
        if (typeof v !== "string") {
          return "Path is required";
        }
        const result = validateCustomConfigPathInput(v);
        return result.ok ? true : result.message;
      },
    },
    { onCancel },
  );

  if (answer.path === undefined) {
    onCancel();
  }

  return String(answer.path).trim();
}

export async function promptApiUrl(
  env: McpUrlEnv = { NODE_ENV: process.env.NODE_ENV },
): Promise<string> {
  const isDev = env.NODE_ENV === "development";
  const answer = await prompts(
    {
      type: "text",
      name: "apiUrl",
      message: isDev
        ? "TaskDesk agent URL (https://..., or http://localhost:1337 in development):"
        : "TaskDesk agent URL (https:// required):",
      ...(isDev ? { initial: "http://localhost:1337" } : {}),
      validate: (v) => {
        if (typeof v !== "string") {
          return "URL is required";
        }
        try {
          validateApiUrl(v, env);
          return true;
        } catch (err: unknown) {
          return err instanceof Error ? err.message : "Invalid URL";
        }
      },
    },
    { onCancel },
  );

  if (answer.apiUrl === undefined) {
    onCancel();
  }

  return validateApiUrl(String(answer.apiUrl), env);
}

export async function promptConfirmOverwrite(
  serverName: string,
  configPath: string,
): Promise<boolean> {
  const answer = await prompts(
    {
      type: "confirm",
      name: "overwrite",
      message: `MCP server "${serverName}" is already in this file (${configPath}). Overwrite it?`,
      initial: false,
    },
    { onCancel },
  );

  if (answer.overwrite === undefined) {
    onCancel();
  }

  return Boolean(answer.overwrite);
}
