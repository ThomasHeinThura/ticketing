const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * A redirect URI a client may register: https, or http on a loopback host (any port); no
 * userinfo, no fragment, no whitespace or backslash.
 */
export function isAllowedRedirectUri(uri: string): boolean {
  if (uri.length === 0 || uri.length > 2048 || /[\s\\]/u.test(uri))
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
