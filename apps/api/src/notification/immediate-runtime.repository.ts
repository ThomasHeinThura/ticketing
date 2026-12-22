import { sql } from "drizzle-orm";
import type { DbTransaction } from "../events/outbox";

export async function isHistoricalImmediateEmailDelivery(
  tx: DbTransaction,
  deliveryId: string,
): Promise<boolean> {
  const result = await tx.execute(sql`
    SELECT (
      s.immediate_email_parity_cutoff_at IS NOT NULL
      AND (d.created_at AT TIME ZONE 'UTC') < s.immediate_email_parity_cutoff_at
    ) AS historical
      FROM notification_delivery d
      JOIN instance_setting s ON s.id = 'singleton'
     WHERE d.id = ${deliveryId}
     LIMIT 1
  `);
  return (
    (result.rows[0] as { historical?: boolean } | undefined)?.historical ===
    true
  );
}
