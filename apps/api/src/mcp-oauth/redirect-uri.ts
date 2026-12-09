const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Reject ASCII control characters (including NUL) so Postgres text writes never 500. */
export function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * A redirect URI a client may register: https, or http on a loopback host (any port); no
 * userinfo, no fragment, no whitespace, backslash, or control characters.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (
    uri.length === 0 ||
    uri.length > 2048 ||
    /[\s\\]/u.test(uri) ||
    hasControlCharacters(uri)
  )
    return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "" || uri.includes("#"))
    return false;
  if (url.hostname === "") return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** Exact string match: case, trailing slash and port all count. */
export function redirectUriMatches(
  registered: readonly string[],
  presented: string,
): boolean {
  return registered.includes(presented);
}

/**
 * Default hosts allowed for zero-config RFC 7591 Dynamic Client Registration when Remote MCP is
 * enabled: ChatGPT, Claude, Perplexity, Microsoft Copilot Studio, and local loopback tools.
 */
export const DEFAULT_DCR_ALLOWED_HOSTS = [
  "chatgpt.com",
  "chat.openai.com",
  "claude.ai",
  "perplexity.ai",
  "*.perplexity.ai",
  "perplexity.com",
  "*.perplexity.com",
  "pplx.ai",
  "*.pplx.ai",
  "global.consent.azure-apim.net",
  "*.consent.azure-apim.net",
  "token.botframework.com",
  "localhost",
  "127.0.0.1",
  "[::1]",
] as const;

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

function isValidPublicDnsSuffix(host: string): boolean {
  if (host.length === 0 || host.length > 253 || IPV4_LITERAL.test(host)) {
    return false;
  }
  const labels = host.split(".");
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1] ?? "";
  if (!/^[a-z]{2,63}$/u.test(tld)) return false;
  return labels.every((label) => DNS_LABEL.test(label));
}

/**
 * Normalizes and validates one admin-configured DCR host pattern: exact loopback (`localhost`,
 * `127.0.0.1`, `[::1]`), an exact multi-label DNS host, or a single-prefix `*.domain.tld`
 * wildcard. Rejects broad wildcards (`*`, `*.com`), raw non-loopback IPs, paths, and ports.
 */
export function normalizeDcrHostPattern(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 253) return null;
  if (LOOPBACK_HOSTS.has(trimmed)) return trimmed;
  if (/[\s/?#@:[\]]/u.test(trimmed)) return null;
  if (trimmed.startsWith("*.")) {
    const suffix = trimmed.slice(2);
    return isValidPublicDnsSuffix(suffix) ? `*.${suffix}` : null;
  }
  return isValidPublicDnsSuffix(trimmed) ? trimmed : null;
}

/** True when `uri` is a valid redirect URI whose hostname matches `allowedHosts`. */
export function isRedirectUriAllowedByHosts(
  uri: string,
  allowedHosts: readonly string[],
): boolean {
  if (!isAllowedRedirectUri(uri)) return false;
  let host: string;
  try {
    host = new URL(uri).hostname.toLowerCase();
  } catch {
    return false;
  }
  return allowedHosts.some((raw) => {
    const pattern = normalizeDcrHostPattern(raw);
    if (!pattern) return false;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      return host.endsWith(`.${suffix}`);
    }
    return host === pattern;
  });
}
