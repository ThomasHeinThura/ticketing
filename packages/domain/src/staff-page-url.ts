/**
 * Whether `url` opens a staff Page on the agent host, which a customer cannot open. The API
 * and the Documents screen share it. Another host is never a Page. A URL that cannot be
 * parsed, or a path on the agent host that cannot be decoded, counts as one.
 */
export function isStaffPageUrl(url: string, agentOrigin: string): boolean {
  try {
    const agent = new URL(agentOrigin);
    const target = new URL(url, agent);
    const host = (value: URL) => value.hostname.replace(/\.$/, "");
    // `port` is empty for a scheme's default, so http and https on default ports match.
    if (
      !/^https?:$/.test(target.protocol) ||
      host(target) !== host(agent) ||
      target.port !== agent.port
    )
      return false;
    const decoded = decodeURIComponent(target.pathname).replace(/^\/+/, "");
    const path = new URL(`/${decoded}`, "http://n").pathname.replace(
      /\/+/g,
      "/",
    );
    return /^\/(?:agent\/projects\/[^/]+|dashboard\/workspace\/[^/]+\/project\/[^/]+)\/pages(?:\/|$)/i.test(
      path,
    );
  } catch {
    return true;
  }
}
