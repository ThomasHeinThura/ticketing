import { databaseErrorCode } from "../identity/grant-closure-retry";

/** PostgreSQL rolls back a deadlock victim. Retry its entire transaction from live state. */
export async function retryDatabaseDeadlock<T>(
  transaction: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await transaction();
    } catch (error) {
      if (databaseErrorCode(error) !== "40P01" || attempt >= 3) throw error;
    }
  }
}
