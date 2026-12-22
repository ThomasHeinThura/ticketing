import { sql } from "drizzle-orm";
import type { DbTransaction } from "../events/outbox";

export async function notificationDeliveryCreatedBefore(
  tx: DbTransaction,
  deliveryId: string,
  cutoff: Date,
): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT (created_at AT TIME ZONE 'UTC') < ${cutoff.toISOString()}::timestamptz AS historical
      FROM notification_delivery
     WHERE id = ${deliveryId}
     LIMIT 1
  `);
  return (
    (result.rows[0] as { historical?: boolean } | undefined)?.historical ===
    true
  );
}
