import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatAuthSetupGuidance, runInstall } from "./index.js";
import { validateApiUrlPromptInput } from "./wizard.js";

const tempDirs: string[] = [];
const originalExitCode = process.exitCode;

afterEach(async () => {
  process.exitCode = originalExitCode;
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempConfigPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "taskdesk-mcp-setup-"));
  tempDirs.push(dir);
  return path.join(dir, "mcp.json");
}

describe("taskdesk-mcp setup / install (MC-12, MC-13)", () => {
  it("MC-12: refuses non-loopback http:// or missing URL in non-interactive setup without writing config", async () => {
    const configPath = await makeTempConfigPath();
    const errors: string[] = [];

    await runInstall(
      [
        "--target",
        "custom",
        "--output",
        configPath,
        "--api-url",
        "http://phish.example",
        "-y",
      ],
      {
        isTTY: false,
        env: {},
        error: (msg) => errors.push(msg),
        log: () => {},
      },
    );

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/https:\/\//i);
    await expect(readFile(configPath, "utf8")).rejects.toThrow();

    process.exitCode = originalExitCode;
    errors.length = 0;

    await runInstall(["--target", "custom", "--output", configPath, "-y"], {
      isTTY: false,
      env: {
        TASKDESK_API_URL: "http://192.168.1.50:1337",
      },
      error: (msg) => errors.push(msg),
      log: () => {},
    });

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/https:\/\//i);
    await expect(readFile(configPath, "utf8")).rejects.toThrow();

    process.exitCode = originalExitCode;
    errors.length = 0;

    await runInstall(["--target", "custom", "--output", configPath, "-y"], {
      isTTY: false,
      env: {},
      error: (msg) => errors.push(msg),
      log: () => {},
    });

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/--api-url/);
    await expect(readFile(configPath, "utf8")).rejects.toThrow();
  });

  it("MC-12: guidance states bearer clamped authority and recommends a dedicated read-only key per client", () => {
    const guidance = formatAuthSetupGuidance();
    expect(guidance).toMatch(/bearer credential/i);
    expect(guidance).toMatch(/clamped.*authority/i);
    expect(guidance).toMatch(/dedicated read-only key per MCP client/i);
    expect(guidance).toContain("TASKDESK_API_KEY");
  });

  it("MC-13: interactive setup validates URL input, walks through target and URL, and never writes secret keys to disk", async () => {
    expect(validateApiUrlPromptInput("http://phish.example")).not.toBe(true);
    expect(validateApiUrlPromptInput("https://ticket.example.com")).toBe(true);
    expect(validateApiUrlPromptInput("http://localhost:1337")).toBe(true);

    const configPath = await makeTempConfigPath();
    const logs: string[] = [];
    const promptTargetSelect = vi.fn(async () => ["custom" as const]);
    const promptCustomConfigPath = vi.fn(async () => configPath);
    const promptApiUrl = vi.fn(async () => "https://ticket.example.com");

    const priorApiKey = process.env.TASKDESK_API_KEY;
    const dummySecret = "tdk_dummy_not_written_to_disk";
    process.env.TASKDESK_API_KEY = dummySecret;
    try {
      await runInstall([], {
        isTTY: true,
        env: {},
        promptTargetSelect,
        promptCustomConfigPath,
        promptApiUrl,
        log: (msg) => logs.push(msg),
        error: (msg) => logs.push(msg),
      });
    } finally {
      if (priorApiKey === undefined) {
        delete process.env.TASKDESK_API_KEY;
      } else {
        process.env.TASKDESK_API_KEY = priorApiKey;
      }
    }

    expect(promptTargetSelect).toHaveBeenCalledTimes(1);
    expect(promptCustomConfigPath).toHaveBeenCalledTimes(1);
    expect(promptApiUrl).toHaveBeenCalledTimes(1);

    const rawText = await readFile(configPath, "utf8");
    expect(rawText).not.toContain(dummySecret);
    const written = JSON.parse(rawText) as {
      mcpServers: {
        taskdesk: { env?: Record<string, string>; args: string[] };
      };
    };
    expect(written.mcpServers.taskdesk.env).toEqual({
      TASKDESK_API_URL: "https://ticket.example.com",
    });
    expect(written.mcpServers.taskdesk.env?.TASKDESK_API_KEY).toBeUndefined();
    const mode = (await stat(configPath)).mode & 0o777;
    expect(mode).toBe(0o600);

    const output = logs.join("\n");
    expect(output).toMatch(/bearer credential/i);
    expect(output).toMatch(/dedicated read-only key/i);
    expect(output).toContain("TASKDESK_API_KEY");
  });

  it("MC-12: permits local loopback http:// --api-url and writes 0600 JSON config cleanly", async () => {
    const configPath = await makeTempConfigPath();

    await runInstall(
      [
        "--target",
        "custom",
        "--output",
        configPath,
        "--api-url",
        "http://localhost:1337/api/",
        "-y",
      ],
      {
        isTTY: false,
        env: {},
        log: () => {},
        error: () => {},
      },
    );

    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      mcpServers: { taskdesk: { env?: Record<string, string> } };
    };
    expect(written.mcpServers.taskdesk.env).toEqual({
      TASKDESK_API_URL: "http://localhost:1337",
    });
  });
});
