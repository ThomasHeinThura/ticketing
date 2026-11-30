import type { GrantRow } from "./grant.repository";
import type { McpOAuthSettings } from "./settings";

/**
 * The two deadlines of a grant, in epoch milliseconds. The owner's current caps are applied
 * on top of the stored ones, so a cap lowered after the grant was made ends it too. Refresh
 * and access-token verification both call this so they can never disagree.
 */
export function grantDeadlines(
  grant: Pick<
    GrantRow,
    "createdAt" | "lastUsedAt" | "absoluteExpiresAt" | "refreshIdleExpiresAt"
  >,
  settings: Pick<McpOAuthSettings, "absoluteSec" | "refreshIdleSec">,
): { absoluteAt: number; idleAt: number } {
  const lastActivity = (grant.lastUsedAt ?? grant.createdAt).getTime();
  const absoluteAt = Math.min(
    grant.absoluteExpiresAt.getTime(),
    grant.createdAt.getTime() + settings.absoluteSec * 1000,
  );
  const idleAt = Math.min(
    grant.refreshIdleExpiresAt.getTime(),
    lastActivity + settings.refreshIdleSec * 1000,
    absoluteAt,
  );
  return { absoluteAt, idleAt };
}
