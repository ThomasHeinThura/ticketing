import { config } from "dotenv-mono";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  accountTableRelations,
  activityTableRelations,
  apikeyTableRelations,
  assetTableRelations,
  columnTableRelations,
  documentLinkTableRelations,
  externalIdentityTableRelations,
  externalLinkTableRelations,
  identityConnectionTableRelations,
  invitationTableRelations,
  labelTableRelations,
  membershipGrantTableRelations,
  membershipTableRelations,
  milestoneTableRelations,
  notificationTableRelations,
  oidcGroupMappingTableRelations,
  organisationQuotaTableRelations,
  organisationTableRelations,
  personTableRelations,
  prerequisiteTableRelations,
  projectSlugClaimTableRelations,
  projectTableRelations,
  provisioningEventTableRelations,
  roleTableRelations,
  savedViewTableRelations,
  scheduledTransitionTableRelations,
  scimConnectionTableRelations,
  scimGroupDirectoryMemberTableRelations,
  scimGroupMappingTableRelations,
  scimGroupMemberTableRelations,
  scimGroupTableRelations,
  serviceCalendarTableRelations,
  sessionTableRelations,
  slaGoalTableRelations,
  slaPolicyTableRelations,
  slaPolicyVersionTableRelations,
  stakeholderTableRelations,
  stateTableRelations,
  stateTemplateTableRelations,
  stepUpConfirmationTableRelations,
  taskActivityTableRelations,
  taskCommentTableRelations,
  taskRelationTableRelations,
  taskReminderSentTableRelations,
  taskTableRelations,
  taskTimeEntryTableRelations,
  teamMemberTableRelations,
  teamTableRelations,
  twoFactorTableRelations,
  userNotificationPreferenceTableRelations,
  userNotificationWorkspaceProjectTableRelations,
  userNotificationWorkspaceRuleTableRelations,
  userPreferenceTableRelations,
  userTableRelations,
  verificationTableRelations,
  watcherTableRelations,
  workflowRuleTableRelations,
  workflowTableRelations,
  workflowTransitionTableRelations,
  workflowVersionTableRelations,
  workItemKeyAliasTableRelations,
  workItemKeyClaimTableRelations,
  workItemTableRelations,
  workItemTypeTableRelations,
  workspaceRoleTableRelations,
  workspaceTableRelations,
  workspaceUserTableRelations,
} from "./relations";
import {
  resolveDatabaseConnectionString,
  resolveMigrationDatabaseConnectionString,
} from "./resolve-database-url";
import {
  accountTable,
  activityTable,
  apiKeyRateLimitCounterTable,
  apikeyTable,
  approvalTable,
  assetTable,
  attachmentTable,
  auditLogTable,
  cannedResponseTable,
  columnTable,
  commentTable,
  commentVersionTable,
  customerInvitationAuthContinuationTable,
  customerInvitationProjectTable,
  customerProjectAccessTable,
  documentLinkTable,
  externalIdentityTable,
  externalLinkTable,
  generalRequestTypeOfferTable,
  identityConnectionTable,
  instanceFeatureFlagTable,
  instancePluginConfigTable,
  instanceSettingTable,
  invitationTable,
  jobLeaseTable,
  labelTable,
  legalHoldTable,
  membershipGrantTable,
  membershipTable,
  milestoneTable,
  notificationPreferenceHandoffTable,
  notificationTable,
  oauthAccessTokenTable,
  oauthAuthCodeTable,
  oauthAuthorizationRequestTable,
  oauthClientTable,
  oauthGrantTable,
  oauthRefreshTokenTable,
  oauthStepUpTable,
  oidcGroupMappingTable,
  organisationDeletionProjectSnapshotTable,
  organisationDeletionSnapshotTable,
  organisationProjectDefaultTable,
  organisationQuotaTable,
  organisationRequestTypeTable,
  organisationTable,
  outboxTable,
  pendingActionTable,
  personTable,
  prerequisiteTable,
  projectContractTable,
  projectFeatureFlagTable,
  projectSlugClaimTable,
  projectTable,
  provisioningEventTable,
  requestParticipantTable,
  requestRateLimitCounterTable,
  requestTypeGroupOrderTable,
  requestTypeTable,
  requestTypeVersionTable,
  roleTable,
  satisfactionRatingTable,
  savedViewTable,
  scheduledTransitionTable,
  scimConnectionTable,
  scimGroupDirectoryMemberTable,
  scimGroupMappingTable,
  scimGroupMemberTable,
  scimGroupTable,
  serviceCalendarTable,
  sessionTable,
  slaGoalTable,
  slaPolicyTable,
  slaPolicyVersionTable,
  stakeholderTable,
  stateTable,
  stateTemplateTable,
  stepUpConfirmationTable,
  submissionMessageTable,
  submissionTable,
  taskActivityTable,
  taskCommentTable,
  taskRelationTable,
  taskReminderSentTable,
  taskTable,
  taskTimeEntryTable,
  teamMemberTable,
  teamTable,
  terminologyOverrideTable,
  twoFactorTable,
  userAvatarTable,
  userNotificationPreferenceTable,
  userNotificationWorkspaceProjectTable,
  userNotificationWorkspaceRuleTable,
  userPreferenceTable,
  userTable,
  verificationTable,
  watcherTable,
  workflowRuleTable,
  workflowTable,
  workflowTransitionTable,
  workflowVersionTable,
  workItemKeyAliasTable,
  workItemKeyClaimTable,
  workItemLabelTable,
  workItemRelationTable,
  workItemReminderSentTable,
  workItemSlaCacheTable,
  workItemTable,
  workItemTypeTable,
  workspaceFeatureFlagTable,
  workspaceRoleTable,
  workspaceTable,
  workspaceUserTable,
} from "./schema";
import {
  cutoverRehearsalTable,
  importReconciliationTable,
} from "./schema-import-reconciliation";
import {
  importChunkTable,
  importMappingProfileTable,
  importPlaceholderClaimTable,
  importProvenanceTable,
  importRecordLinkTable,
  importRunTable,
} from "./schema-imports";
import { withUtcDatabaseSession } from "./utc-connection-string";

config();

export const schema = {
  oauthAccessTokenTable,
  oauthAuthCodeTable,
  oauthAuthorizationRequestTable,
  oauthClientTable,
  oauthGrantTable,
  oauthRefreshTokenTable,
  oauthStepUpTable,
  savedViewTable,
  serviceCalendarTable,
  slaGoalTable,
  slaPolicyTable,
  slaPolicyVersionTable,
  userPreferenceTable,
  savedViewTableRelations,
  serviceCalendarTableRelations,
  slaGoalTableRelations,
  slaPolicyTableRelations,
  slaPolicyVersionTableRelations,
  userPreferenceTableRelations,
  approvalTable,
  instanceFeatureFlagTable,
  projectFeatureFlagTable,
  requestParticipantTable,
  satisfactionRatingTable,
  workspaceFeatureFlagTable,
  accountTable,
  assetTable,
  activityTable,
  attachmentTable,
  auditLogTable,
  taskActivityTable,
  apikeyTable,
  apiKeyRateLimitCounterTable,
  requestRateLimitCounterTable,
  cannedResponseTable,
  columnTable,
  commentTable,
  commentVersionTable,
  taskCommentTable,
  documentLinkTable,
  externalLinkTable,
  instanceSettingTable,
  instancePluginConfigTable,
  externalIdentityTable,
  identityConnectionTable,
  membershipGrantTable,
  oidcGroupMappingTable,
  provisioningEventTable,
  scimConnectionTable,
  scimGroupDirectoryMemberTable,
  scimGroupMappingTable,
  scimGroupMemberTable,
  scimGroupTable,
  invitationTable,
  customerInvitationAuthContinuationTable,
  customerInvitationProjectTable,
  customerProjectAccessTable,
  importRunTable,
  importReconciliationTable,
  cutoverRehearsalTable,
  importMappingProfileTable,
  importRecordLinkTable,
  importChunkTable,
  importPlaceholderClaimTable,
  importProvenanceTable,
  jobLeaseTable,
  labelTable,
  workItemLabelTable,
  workItemRelationTable,
  workItemSlaCacheTable,
  legalHoldTable,
  membershipTable,
  milestoneTable,
  projectContractTable,
  notificationTable,
  notificationPreferenceHandoffTable,
  outboxTable,
  organisationProjectDefaultTable,
  organisationDeletionSnapshotTable,
  organisationDeletionProjectSnapshotTable,
  organisationQuotaTable,
  generalRequestTypeOfferTable,
  organisationRequestTypeTable,
  organisationTable,
  pendingActionTable,
  personTable,
  prerequisiteTable,
  projectSlugClaimTable,
  projectTable,
  requestTypeGroupOrderTable,
  requestTypeTable,
  requestTypeVersionTable,
  roleTable,
  sessionTable,
  stepUpConfirmationTable,
  submissionMessageTable,
  submissionTable,
  stakeholderTable,
  stateTable,
  stateTemplateTable,
  taskRelationTable,
  taskReminderSentTable,
  workItemReminderSentTable,
  taskTable,
  teamMemberTable,
  teamTable,
  taskTimeEntryTable,
  twoFactorTable,
  userTable,
  userAvatarTable,
  userNotificationPreferenceTable,
  userNotificationWorkspaceProjectTable,
  userNotificationWorkspaceRuleTable,
  verificationTable,
  watcherTable,
  workflowRuleTable,
  workflowTable,
  workflowTransitionTable,
  workflowVersionTable,
  scheduledTransitionTable,
  workItemKeyAliasTable,
  workItemKeyClaimTable,
  workItemTable,
  workItemTypeTable,
  workspaceRoleTable,
  terminologyOverrideTable,
  workspaceTable,
  workspaceUserTable,
  accountTableRelations,
  assetTableRelations,
  activityTableRelations,
  taskActivityTableRelations,
  apikeyTableRelations,
  columnTableRelations,
  taskCommentTableRelations,
  documentLinkTableRelations,
  externalLinkTableRelations,
  invitationTableRelations,
  externalIdentityTableRelations,
  identityConnectionTableRelations,
  membershipGrantTableRelations,
  oidcGroupMappingTableRelations,
  provisioningEventTableRelations,
  scimConnectionTableRelations,
  scimGroupDirectoryMemberTableRelations,
  scimGroupMappingTableRelations,
  scimGroupMemberTableRelations,
  scimGroupTableRelations,
  labelTableRelations,
  membershipTableRelations,
  milestoneTableRelations,
  notificationTableRelations,
  organisationQuotaTableRelations,
  organisationTableRelations,
  personTableRelations,
  prerequisiteTableRelations,
  projectSlugClaimTableRelations,
  projectTableRelations,
  roleTableRelations,
  sessionTableRelations,
  stepUpConfirmationTableRelations,
  stakeholderTableRelations,
  stateTableRelations,
  stateTemplateTableRelations,
  taskRelationTableRelations,
  taskReminderSentTableRelations,
  taskTableRelations,
  teamMemberTableRelations,
  teamTableRelations,
  taskTimeEntryTableRelations,
  twoFactorTableRelations,
  userTableRelations,
  userNotificationPreferenceTableRelations,
  userNotificationWorkspaceProjectTableRelations,
  userNotificationWorkspaceRuleTableRelations,
  verificationTableRelations,
  watcherTableRelations,
  workflowRuleTableRelations,
  workflowTableRelations,
  workflowTransitionTableRelations,
  workflowVersionTableRelations,
  scheduledTransitionTableRelations,
  workItemKeyAliasTableRelations,
  workItemKeyClaimTableRelations,
  workItemTableRelations,
  workItemTypeTableRelations,
  workspaceRoleTableRelations,
  workspaceTableRelations,
  workspaceUserTableRelations,
};

export type DatabaseInstance = ReturnType<typeof drizzle<typeof schema>>;

let pool: Pool | undefined;
let dbInstance: DatabaseInstance | undefined;

export function getDatabasePool(): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: withUtcDatabaseSession(
        resolveDatabaseConnectionString(),
      ),
      // Fail fast when Railway's internal network is slow rather than hanging
      // indefinitely and blocking every API request.
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      max: 10,
      // The reach predicates make thousands of small expressions, and JIT-compiling them took
      // seconds for queries that run in milliseconds. Set per connection, not as a startup
      // option: PgBouncer refuses a connection that asks for one it does not track.
      onConnect: async (client) => {
        await client.query("SET jit = off");
      },
    });

    // node-postgres emits "error" on the pool when an IDLE client dies
    // server-side (a Postgres restart/blip). An EventEmitter with no "error"
    // listener throws on that event, which is an unhandled exception that
    // crashes the whole process — turning a brief database outage into a
    // full restart, exactly what the liveness/readiness split
    // (docs/guide/install-and-deploy.md) exists to
    // prevent. A regularly-polled /api/public/health/ready makes an idle
    // pooled client, and therefore this failure mode, routinely reachable
    // rather than theoretical.
    pool.on("error", (error) => {
      console.error("Database pool: idle client error", error);
    });
    // The pool's listener covers idle clients only. A socket failure on a CHECKED-OUT client emits
    // "error" on the client itself; with no listener that is an unhandled exception that crashes the
    // process before an in-flight query's rejection can be retried. The query still rejects normally.
    pool.on("connect", (client) => {
      client.on("error", (error) => {
        console.error("Database pool: client error", error);
      });
    });
  }

  return pool;
}

export function getDatabase(): DatabaseInstance {
  if (!dbInstance) {
    dbInstance = drizzle(getDatabasePool(), {
      schema,
    });
  }

  return dbInstance;
}

// --- migration/owner connection (issue #296) -------------------------------
//
// A separate pool, from a separate connection string
// (`resolveMigrationDatabaseConnectionString`), used only during startup: Drizzle's
// `migrate()`, the hand-written pre-migrate schema fixups in `runStartupTasks`, and
// `ensureApplicationRole`'s role/grant bootstrap all run DDL and must run as the
// role that owns the tables, never as the application role `getDatabase()` serves
// requests with. Kept apart from `pool`/`dbInstance` above so the two connections
// can never be silently conflated, and closed (`closeMigrationPool`) once startup
// finishes — nothing after boot needs it, and holding it open would just be two
// pools competing for the database's `max_connections`.
let migrationPool: Pool | undefined;
let migrationDbInstance: DatabaseInstance | undefined;

export const MIGRATION_LOCK_TIMEOUT_MS = 15_000;

export function withMigrationDatabaseSession(connectionString: string): string {
  const url = new URL(withUtcDatabaseSession(connectionString));
  const options = url.searchParams.get("options");
  url.searchParams.set(
    "options",
    `${options ? `${options} ` : ""}-c lock_timeout=${MIGRATION_LOCK_TIMEOUT_MS}`,
  );
  return url.toString();
}

export function getMigrationDatabasePool(): Pool {
  if (!migrationPool) {
    migrationPool = new Pool({
      connectionString: withMigrationDatabaseSession(
        resolveMigrationDatabaseConnectionString(),
      ),
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      // One client retains the migration advisory lock while Drizzle's dialect
      // and the transactional provenance cutover use a second pooled connection.
      max: 2,
    });

    migrationPool.on("error", (error) => {
      console.error("Migration database pool: idle client error", error);
    });
  }

  return migrationPool;
}

export function getMigrationDatabase(): DatabaseInstance {
  if (!migrationDbInstance) {
    migrationDbInstance = drizzle(getMigrationDatabasePool(), {
      schema,
    });
  }

  return migrationDbInstance;
}

/**
 * Ends the migration pool's connection(s). Safe to call even if the pool was never
 * created (single-URL mode resolves to the same connection string as the app
 * pool, but still gets its own `Pool` instance here — closing it does not touch
 * `pool`/`dbInstance` above).
 */
export async function closeMigrationPool(): Promise<void> {
  if (migrationPool) {
    const toClose = migrationPool;
    migrationPool = undefined;
    migrationDbInstance = undefined;
    await toClose.end();
  }
}

const db = new Proxy({} as DatabaseInstance, {
  get(_target, property, receiver) {
    const value = Reflect.get(getDatabase(), property, receiver);

    if (typeof value === "function") {
      return value.bind(getDatabase());
    }

    return value;
  },
});

export default db;
