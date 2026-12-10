import { and, eq, gt, isNull, or } from "drizzle-orm";
import type db from "../database";
import { schema } from "../database";
import { dbClockUtc } from "../utils/db-time";

export type EligibleSsoStepUpIdentity = {
  sessionId: string;
  sessionConnectionId: string | null;
  connectionId: string;
  userId: string;
  personId: string;
  personActive: boolean;
  personSide: string;
  subject: string;
  identityActive: boolean;
  connectionEnabled: boolean;
  portalScope: string;
  tenantId: string | null;
  issuer: string;
  clientId: string;
  clientSecret: Buffer | null;
  redirectUri: string | null;
  configVersion: number;
  mfaUpstreamMode: string;
};

/**
 * Resolves the single active agent OIDC connection eligible for `sso_prompt_login` step-up.
 * If the session came from OIDC, binds strictly to `session.identityConnectionId`.
 * If the session is local (e.g. Email OTP), admits the user's single active linked agent
 * connection so passwordless Entra-linked users can step up without a local password.
 */
export async function resolveEligibleSsoStepUpIdentity(
  executor: Pick<typeof db, "select">,
  input: {
    sessionId: string;
    userId: string;
    personId: string;
    expectedConnectionId?: string;
    expectedIssuer?: string;
    expectedSubject?: string;
    expectedClientId?: string;
    expectedConfigVersion?: number;
    forUpdate?: boolean;
  },
): Promise<EligibleSsoStepUpIdentity | null> {
  const conditions = [
    eq(schema.sessionTable.id, input.sessionId),
    eq(schema.sessionTable.userId, input.userId),
    eq(schema.sessionTable.portal, "agent"),
    gt(schema.sessionTable.expiresAt, dbClockUtc()),
    isNull(schema.sessionTable.impersonatedBy),
    eq(schema.personTable.active, true),
    eq(schema.personTable.side, "staff"),
    eq(schema.identityConnectionTable.enabled, true),
    eq(schema.identityConnectionTable.portalScope, "agent"),
    eq(schema.identityConnectionTable.mfaUpstreamMode, "off"),
    eq(schema.externalIdentityTable.active, true),
    or(
      isNull(schema.sessionTable.identityConnectionId),
      eq(
        schema.sessionTable.identityConnectionId,
        schema.identityConnectionTable.id,
      ),
    ),
  ];
  if (input.expectedConnectionId !== undefined) {
    conditions.push(
      eq(schema.identityConnectionTable.id, input.expectedConnectionId),
    );
  }
  if (input.expectedIssuer !== undefined) {
    conditions.push(
      eq(schema.identityConnectionTable.issuer, input.expectedIssuer),
    );
  }
  if (input.expectedSubject !== undefined) {
    conditions.push(
      eq(schema.externalIdentityTable.subject, input.expectedSubject),
    );
  }
  if (input.expectedClientId !== undefined) {
    conditions.push(
      eq(schema.identityConnectionTable.clientId, input.expectedClientId),
    );
  }
  if (input.expectedConfigVersion !== undefined) {
    conditions.push(
      eq(
        schema.identityConnectionTable.configVersion,
        input.expectedConfigVersion,
      ),
    );
  }
  const baseQuery = executor
    .select({
      sessionId: schema.sessionTable.id,
      sessionConnectionId: schema.sessionTable.identityConnectionId,
      connectionId: schema.identityConnectionTable.id,
      userId: schema.sessionTable.userId,
      personId: schema.personTable.id,
      personActive: schema.personTable.active,
      personSide: schema.personTable.side,
      subject: schema.externalIdentityTable.subject,
      identityActive: schema.externalIdentityTable.active,
      connectionEnabled: schema.identityConnectionTable.enabled,
      portalScope: schema.identityConnectionTable.portalScope,
      tenantId: schema.identityConnectionTable.tenantId,
      issuer: schema.identityConnectionTable.issuer,
      clientId: schema.identityConnectionTable.clientId,
      clientSecret: schema.identityConnectionTable.clientSecret,
      redirectUri: schema.identityConnectionTable.redirectUri,
      configVersion: schema.identityConnectionTable.configVersion,
      mfaUpstreamMode: schema.identityConnectionTable.mfaUpstreamMode,
    })
    .from(schema.sessionTable)
    .innerJoin(
      schema.personTable,
      and(
        eq(schema.personTable.userId, schema.sessionTable.userId),
        eq(schema.personTable.id, input.personId),
      ),
    )
    .innerJoin(
      schema.externalIdentityTable,
      and(
        eq(schema.externalIdentityTable.userId, schema.sessionTable.userId),
        eq(schema.externalIdentityTable.personId, schema.personTable.id),
      ),
    )
    .innerJoin(
      schema.identityConnectionTable,
      and(
        eq(
          schema.identityConnectionTable.id,
          schema.externalIdentityTable.identityConnectionId,
        ),
        eq(
          schema.identityConnectionTable.issuer,
          schema.externalIdentityTable.issuer,
        ),
      ),
    )
    .where(and(...conditions));
  const rows = await (input.forUpdate
    ? baseQuery.for("update").limit(2)
    : baseQuery.limit(2));
  if (rows.length !== 1) return null;
  const row = rows[0];
  if (
    !row ||
    (row.sessionConnectionId !== null &&
      row.sessionConnectionId !== row.connectionId)
  ) {
    return null;
  }
  return row;
}
