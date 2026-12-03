export type McpUrlEnv = { NODE_ENV?: string | undefined };

/**
 * TaskDesk API base URL without trailing slash and without `/api` suffix.
 */
export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  try {
    const u = new URL(trimmed);
    let path = u.pathname.replace(/\/+$/, "");
    if (path === "/api" || path.endsWith("/api")) {
      path = path.replace(/\/?api$/, "") || "/";
      u.pathname = path;
    }
    return `${u.protocol}//${u.host}${path === "/" ? "" : path}`;
  } catch {
    return trimmed.replace(/\/api\/?$/, "").replace(/\/+$/, "");
  }
}

/**
 * Validates and normalizes `TASKDESK_API_URL` (`MC-12`):
 * requires `https://` outside development (`NODE_ENV=development`) and rejects
 * missing hostnames, embedded credentials, and non-HTTP schemes.
 */
export function validateApiUrl(
  raw: string,
  env: McpUrlEnv = { NODE_ENV: process.env.NODE_ENV },
): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(
      "TASKDESK_API_URL is required and must use https:// outside development.",
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("Invalid TASKDESK_API_URL: expected a valid https:// URL.");
  }
  if (!url.hostname) {
    throw new Error("Invalid TASKDESK_API_URL: hostname is required.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(
      "Invalid TASKDESK_API_URL: URL credentials are not allowed.",
    );
  }
  if (url.protocol === "https:") {
    return normalizeBaseUrl(trimmed);
  }
  if (url.protocol === "http:" && env.NODE_ENV === "development") {
    return normalizeBaseUrl(trimmed);
  }
  throw new Error(
    "Refusing insecure TASKDESK_API_URL: https:// is required unless NODE_ENV=development.",
  );
}
