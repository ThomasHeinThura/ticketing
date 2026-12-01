import { sql } from "drizzle-orm";
import db, { schema } from "../database";

export type FixedWindowDecision = {
  allowed: boolean;
  retryAfterSeconds: number;
};

/**
 * One hit on a shared fixed-window counter (`request_rate_limit_counter`). `keyHash` is a keyed
 * digest; no raw address or client id is stored.
 */
export async function hitFixedWindow(
  bucket:
    | "mcp_oauth_ip"
    | "mcp_oauth_client"
    | "session_write"
    | "mcp_transport",
  keyHash: string,
  windowMs: number,
  max: number,
): Promise<FixedWindowDecision> {
  const table = schema.requestRateLimitCounterTable;
  const result = await db.execute(sql`
    WITH rate_clock AS (SELECT clock_timestamp() AS now)
    INSERT INTO ${table}
      (bucket, key_hash, window_started_at, count, expires_at, created_at, updated_at)
    SELECT ${bucket}, ${keyHash}, rate_clock.now, 1,
      rate_clock.now + (${windowMs} * interval '1 millisecond'),
      rate_clock.now, rate_clock.now
    FROM rate_clock
    ON CONFLICT (bucket, key_hash) DO UPDATE SET
      window_started_at = CASE
        WHEN ${table}.window_started_at + (${windowMs} * interval '1 millisecond')
          <= EXCLUDED.window_started_at THEN EXCLUDED.window_started_at
        ELSE ${table}.window_started_at
      END,
      count = CASE
        WHEN ${table}.window_started_at + (${windowMs} * interval '1 millisecond')
          <= EXCLUDED.window_started_at THEN 1
        ELSE LEAST(${table}.count + 1, ${max} + 1)
      END,
      expires_at = CASE
        WHEN ${table}.window_started_at + (${windowMs} * interval '1 millisecond')
          <= EXCLUDED.window_started_at THEN EXCLUDED.expires_at
        ELSE ${table}.expires_at
      END,
      updated_at = EXCLUDED.updated_at
    RETURNING count,
      extract(epoch FROM (window_started_at + (${windowMs} * interval '1 millisecond') - clock_timestamp())) AS retry_seconds
  `);
  const row = result.rows[0] as
    | { count: number; retry_seconds: number | string }
    | undefined;
  if (!row) throw new Error("MCP OAuth limiter unavailable");
  const allowed = row.count <= max;
  return {
    allowed,
    retryAfterSeconds: allowed
      ? 0
      : Math.max(1, Math.ceil(Number(row.retry_seconds))),
  };
}
