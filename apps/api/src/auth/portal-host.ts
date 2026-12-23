export type AuthPortal = "agent" | "customer";

export function portalForHost(
  host: string | null | undefined,
): AuthPortal | null {
  const agentOrigin = process.env.TASKDESK_AGENT_URL || "http://localhost:5173";
  const customerOrigin =
    process.env.TASKDESK_PORTAL_URL || "http://localhost:5174";
  if (!host) {
    return process.env.NODE_ENV === "test" &&
      new URL(agentOrigin).hostname === "localhost"
      ? "agent"
      : null;
  }
  const normalized = host.toLowerCase();
  for (const [portal, origin] of [
    ["agent", agentOrigin],
    ["customer", customerOrigin],
  ] as const) {
    try {
      if (new URL(origin).host.toLowerCase() === normalized) return portal;
    } catch {
      return null;
    }
  }
  return null;
}
