import { eq } from "drizzle-orm";
import { schema } from "../database";
import type { Executor } from "../database/executor";

const T = schema.instanceSettingTable;

/** The instance switch and per-workspace cap for workspace-created customer organisations. */
export async function readOrganisationManagerSettings(executor: Executor) {
  const [row] = await executor
    .select({
      mayCreate: T.workspaceManagersMayCreateOrganisations,
      cap: T.workspaceOrganisationCap,
    })
    .from(T)
    .where(eq(T.id, "singleton"))
    .limit(1);
  return row ?? { mayCreate: false, cap: 25 };
}
