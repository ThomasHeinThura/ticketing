function isLocalLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "[::1]" ||
    normalized === "::1"
  );
}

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
 * allows `https://` for any host, allows `http://` only for local loopback
 * development hosts (`localhost`, `127.0.0.1`, `[::1]`), and refuses
 * missing hostnames, embedded credentials, and non-HTTP schemes.
 */
export function validateApiUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(
      "TASKDESK_API_URL is required and must use https:// for remote hosts.",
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
  if (url.protocol === "http:" && isLocalLoopbackHost(url.hostname)) {
    return normalizeBaseUrl(trimmed);
  }
  throw new Error(
    "Refusing insecure TASKDESK_API_URL: https:// is required for non-loopback hosts.",
  );
}
