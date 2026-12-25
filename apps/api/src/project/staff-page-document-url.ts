/** Invalid URLs are treated as unsafe for customer visibility. */
export function isStaffPageDocumentUrl(
  url: string,
  agentOrigin: string,
): boolean {
  try {
    const parsed = new URL(url, agentOrigin);
    const decoded = decodeURIComponent(parsed.pathname);
    const path = new URL(
      `/${decoded.replace(/^\/+/, "")}`,
      "http://n",
    ).pathname.replace(/\/+/g, "/");
    if (parsed.origin !== new URL(agentOrigin).origin) return false;
    return (
      /^\/agent\/projects\/[^/]+\/pages(?:\/.*)?$/iu.test(path) ||
      /^\/dashboard\/workspace\/[^/]+\/project\/[^/]+\/pages(?:\/.*)?$/iu.test(
        path,
      )
    );
  } catch {
    return true;
  }
}
