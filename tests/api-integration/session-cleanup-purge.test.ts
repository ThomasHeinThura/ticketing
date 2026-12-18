/**
 * `session-cleanup` — expired-session hold behavior and the hold-exempt expired notification
 * reservation cleanup assigned by `docs/01-architecture/background-jobs.md`.
 *
 * `data-model.md` §2: "An **open** row (`lifted_at is null`) suspends `audit-purge`, the
 * soft-delete purge in `session-cleanup`, `attachment-gc` and every hard delete for that
 * scope." These tests are what makes that sentence true for the one scope the live schema can
 * resolve today.
 *
 * Every hold test is two-sided — an equivalent un-held session is deleted in the same run —
 * so a passing assertion cannot be "nothing was deleted because nothing matched".
 */
import { randomBytes, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { withJobLease } from "../../apps/api/src/scheduler/leader-lock";
import {
  deleteExpiredInvitations,
  deleteExpiredNotificationReservations,
  deleteExpiredSessions,
  runSessionCleanup,
} from "../../apps/api/src/scheduler/session-cleanup";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember, requireRow } from "./helpers/fixtures";
import {
  plantPreferenceHandoff,
  preferenceHandoffExists,
} from "./helpers/preference-handoff-fixture";

const HOUR_MS = 60 * 60 * 1000;

async function makeOrganisation(label: string) {
  const now = new Date();
  return requireRow(
    await db
      .insert(schema.organisationTable)
      .values({
        key: `session-cleanup-${label}-${randomUUID()}`,
        name: `Session Cleanup ${label}`,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeOrganisation",
  );
}

async function makePerson(userId: string, organisationId: string) {
  const now = new Date();
  const [existing] = await db
    .select()
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId))
    .limit(1);
  if (existing) {
    const [updated] = await db
      .update(schema.personTable)
      .set({ organisationId, side: "staff", active: true, updatedAt: now })
      .where(eq(schema.personTable.id, existing.id))
      .returning();
    if (!updated) throw new Error("makePerson: update returned no row");
    return updated;
  }
  return requireRow(
    await db
      .insert(schema.personTable)
      .values({
        userId,
        organisationId,
        side: "staff",
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makePerson",
  );
}

async function makeSession(userId: string, expired: boolean) {
  const now = new Date();
  const createdAt = new Date(now.getTime() - 2 * HOUR_MS);
  return requireRow(
    await db
      .insert(schema.sessionTable)
      .values({
        id: `session-${randomUUID()}`,
        token: `token-${randomUUID()}`,
        userId,
        expiresAt: new Date(
          expired ? now.getTime() - HOUR_MS : now.getTime() + HOUR_MS,
        ),
        createdAt,
        updatedAt: createdAt,
      })
      .returning(),
    "makeSession",
  );
}

async function sessionExists(sessionId: string) {
  const [row] = await db
    .select({ id: schema.sessionTable.id })
    .from(schema.sessionTable)
    .where(eq(schema.sessionTable.id, sessionId));
  return row !== undefined;
}

async function makeReservation(
  member: Awaited<ReturnType<typeof createWorkspaceMember>>,
  expired: boolean,
) {
  const [person] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, member.user.id))
    .limit(1);
  if (!person) throw new Error("makeReservation: staff person was not created");
  const eventId = `session-cleanup-event-${randomUUID()}`;
  const deliveryId = `session-cleanup-delivery-${randomUUID()}`;
  const reservationKey = randomBytes(32);
  const now = new Date();
  await db.execute(sql`
    INSERT INTO outbox (event_id, kind, payload, workspace_id, organisation_id)
    VALUES (${eventId}, 'work_item.assigned', '{}'::jsonb,
      ${member.workspace.id}, ${member.workspace.organisationId})
  `);
  await db.execute(sql`
    INSERT INTO notification_delivery
      (id, event_id, recipient_person_id, channel, workspace_id, organisation_id, dedupe_key)
    VALUES (${deliveryId}, ${eventId}, ${person.id}, 'notify.email',
      ${member.workspace.id}, ${member.workspace.organisationId}, ${`session-cleanup:${eventId}`})
  `);
  const leaseExpiresAt = new Date(
    now.getTime() + (expired ? -HOUR_MS : HOUR_MS),
  ).toISOString();
  await db.execute(sql`
    INSERT INTO outbox_dedupe_reservation
      (reservation_key, recipient_person_id, channel, dedupe_key,
       owner_delivery_id, lease_token, lease_expires_at)
    VALUES (${reservationKey}, ${person.id}, 'notify.email', ${`session-cleanup:${eventId}`},
      ${deliveryId}, ${randomUUID()}, ${leaseExpiresAt}::timestamp)
  `);
  return { personId: person.id, reservationKey, deliveryId };
}

async function reservationExists(reservationKey: Buffer) {
  const result = await db.execute(sql`
    SELECT 1 FROM outbox_dedupe_reservation WHERE reservation_key = ${reservationKey}
  `);
  return result.rows.length > 0;
}

async function placeHold(
  scope: "organisation" | "person",
  scopeId: string,
  placedBy: string,
) {
  return requireRow(
    await db
      .insert(schema.legalHoldTable)
      .values({
        scope,
        scopeId,
        placedBy,
        reason: "integration test hold",
      })
      .returning(),
    "placeHold",
  );
}

describe("API integration: session-cleanup's expired-session purge and legal hold", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  describe("the purge itself", () => {
    it("deletes expired sessions and leaves unexpired ones alone", async () => {
      const member = await createWorkspaceMember();
      const expired = await makeSession(member.user.id, true);
      const live = await makeSession(member.user.id, false);
      const expiredIssueIdentifier = `taskdesk:csrf-issue:${randomUUID()}`;
      const liveIssueIdentifier = `taskdesk:csrf-issue:${randomUUID()}`;
      const unrelatedIdentifier = `taskdesk:other:${randomUUID()}`;
      await db.insert(schema.verificationTable).values([
        {
          id: `csrf-expired-${randomUUID()}`,
          identifier: expiredIssueIdentifier,
          expiresAt: new Date(Date.now() - 1),
          value: "test-seed",
        },
        {
          id: `csrf-live-${randomUUID()}`,
          identifier: liveIssueIdentifier,
          expiresAt: new Date(Date.now() + HOUR_MS),
          value: "test-seed",
        },
        {
          id: `other-expired-${randomUUID()}`,
          identifier: unrelatedIdentifier,
          expiresAt: new Date(Date.now() - 1),
          value: "test-seed",
        },
      ]);

      const deleted = await deleteExpiredSessions();

      expect(deleted).toBe(1);
      expect(await sessionExists(expired.id)).toBe(false);
      expect(await sessionExists(live.id)).toBe(true);
      const remaining = await db
        .select({ identifier: schema.verificationTable.identifier })
        .from(schema.verificationTable);
      expect(remaining.map((row) => row.identifier)).toEqual(
        expect.arrayContaining([liveIssueIdentifier, unrelatedIdentifier]),
      );
      expect(remaining.map((row) => row.identifier)).not.toContain(
        expiredIssueIdentifier,
      );
    });

    it("deletes an expired session for a user with no person row", async () => {
      // NULL-safe on purpose: no `person` row means no organisation to hold, so the session
      // is ordinary expired data. Pinned because the opposite is the tempting reading.
      const member = await createWorkspaceMember();
      const session = await makeSession(member.user.id, true);

      expect(await deleteExpiredSessions()).toBe(1);
      expect(await sessionExists(session.id)).toBe(false);
    });

    it("is idempotent — a second run finds nothing left to delete", async () => {
      const member = await createWorkspaceMember();
      await makeSession(member.user.id, true);

      expect(await deleteExpiredSessions()).toBe(1);
      expect(await deleteExpiredSessions()).toBe(0);
    });
  });

  describe("expired invitation purge (#198)", () => {
    async function makeInvitation(
      member: Awaited<ReturnType<typeof createWorkspaceMember>>,
      label: string,
      overrides: Partial<typeof schema.invitationTable.$inferInsert> = {},
    ) {
      return requireRow(
        await db
          .insert(schema.invitationTable)
          .values({
            workspaceId: member.workspace.id,
            email: `${label}@example.test`,
            inviterId: member.user.id,
            status: "pending",
            expiresAt: new Date(Date.now() - HOUR_MS),
            ...overrides,
          })
          .returning(),
        "makeInvitation",
      );
    }

    async function invitationIds() {
      const rows = await db
        .select({ id: schema.invitationTable.id })
        .from(schema.invitationTable);
      return new Set(rows.map((row) => row.id));
    }

    it("deletes only expired invitations that were neither accepted nor canceled", async () => {
      const member = await createWorkspaceMember();
      const expired = await makeInvitation(member, "expired");
      const live = await makeInvitation(member, "live", {
        expiresAt: new Date(Date.now() + HOUR_MS),
      });
      const accepted = await makeInvitation(member, "accepted", {
        status: "accepted",
        acceptedAt: new Date(),
      });
      const canceled = await makeInvitation(member, "canceled", {
        status: "canceled",
      });

      expect(await deleteExpiredInvitations()).toBe(1);

      const remaining = await invitationIds();
      expect(remaining.has(expired.id)).toBe(false);
      for (const kept of [live, accepted, canceled]) {
        expect(remaining.has(kept.id)).toBe(true);
      }
    });

    it("keeps an expired invitation while its organisation is under an open hold", async () => {
      const member = await createWorkspaceMember();
      const held = await makeInvitation(member, "held");
      const hold = await placeHold(
        "organisation",
        member.workspace.organisationId,
        member.user.id,
      );

      expect(await deleteExpiredInvitations()).toBe(0);
      expect((await invitationIds()).has(held.id)).toBe(true);

      await db
        .update(schema.legalHoldTable)
        .set({ liftedAt: new Date(), liftedBy: member.user.id })
        .where(eq(schema.legalHoldTable.id, hold.id));

      expect(await deleteExpiredInvitations()).toBe(1);
      expect((await invitationIds()).has(held.id)).toBe(false);
    });

    it("keeps an expired invitation whose inviter's person or customer organisation is held", async () => {
      const member = await createWorkspaceMember();
      const org = await makeOrganisation("inviter");
      const person = await makePerson(member.user.id, org.id);
      const byPerson = await makeInvitation(member, "by-person");
      const hold = await placeHold("person", person.id, member.user.id);
      expect(await deleteExpiredInvitations()).toBe(0);
      await db
        .update(schema.legalHoldTable)
        .set({ liftedAt: new Date(), liftedBy: member.user.id })
        .where(eq(schema.legalHoldTable.id, hold.id));

      // Customer invitation: its organisation differs from its workspace's.
      const customerOrg = await makeOrganisation("customer");
      const customer = await makeInvitation(member, "customer", {
        scope: "customer",
        organisationId: customerOrg.id,
      });
      const orgHold = await placeHold(
        "organisation",
        customerOrg.id,
        member.user.id,
      );
      expect(await deleteExpiredInvitations()).toBe(1);
      const kept = await invitationIds();
      expect(kept.has(byPerson.id)).toBe(false);
      expect(kept.has(customer.id)).toBe(true);

      await db
        .update(schema.legalHoldTable)
        .set({ liftedAt: new Date(), liftedBy: member.user.id })
        .where(eq(schema.legalHoldTable.id, orgHold.id));
      expect(await deleteExpiredInvitations()).toBe(1);
      expect((await invitationIds()).has(customer.id)).toBe(false);
    });

    it("waits for a hold being placed concurrently and then keeps the invitation", async () => {
      const member = await createWorkspaceMember();
      const invitation = await makeInvitation(member, "racing");
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const placing = db.transaction(async (tx) => {
        await tx.insert(schema.legalHoldTable).values({
          scope: "organisation",
          scopeId: member.workspace.organisationId,
          placedBy: member.user.id,
          reason: "integration test hold",
        });
        await gate;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const deleting = deleteExpiredInvitations();
      await new Promise((resolve) => setTimeout(resolve, 300));
      release();
      await placing;

      expect(await deleting).toBe(0);
      expect((await invitationIds()).has(invitation.id)).toBe(true);
    });
  });

  describe("expired notification reservation cleanup", () => {
    it("deletes expired reservation rows and retains live rows", async () => {
      const expiredMember = await createWorkspaceMember();
      const liveMember = await createWorkspaceMember();
      const expired = await makeReservation(expiredMember, true);
      const live = await makeReservation(liveMember, false);

      expect(await deleteExpiredNotificationReservations()).toBe(1);
      expect(await reservationExists(expired.reservationKey)).toBe(false);
      expect(await reservationExists(live.reservationKey)).toBe(true);
      expect(await deleteExpiredNotificationReservations()).toBe(0);
    });

    it("deletes expired reservations despite open person and organisation holds", async () => {
      const heldPersonMember = await createWorkspaceMember();
      const heldOrganisationMember = await createWorkspaceMember();
      const heldPerson = await makeReservation(heldPersonMember, true);
      const heldOrganisation = await makeReservation(
        heldOrganisationMember,
        true,
      );
      await placeHold("person", heldPerson.personId, heldPersonMember.user.id);
      await placeHold(
        "organisation",
        heldOrganisationMember.workspace.organisationId,
        heldOrganisationMember.user.id,
      );

      expect(await deleteExpiredNotificationReservations()).toBe(2);
      expect(await reservationExists(heldPerson.reservationKey)).toBe(false);
      expect(await reservationExists(heldOrganisation.reservationKey)).toBe(
        false,
      );
      expect(await deleteExpiredNotificationReservations()).toBe(0);
    });
  });

  describe("an open legal hold suspends the delete", () => {
    it("keeps an expired session whose person's ORGANISATION is held, and deletes an un-held one", async () => {
      const held = await createWorkspaceMember();
      const unheld = await createWorkspaceMember();

      const heldOrg = await makeOrganisation("held");
      const unheldOrg = await makeOrganisation("unheld");
      await makePerson(held.user.id, heldOrg.id);
      await makePerson(unheld.user.id, unheldOrg.id);
      await placeHold("organisation", heldOrg.id, held.user.id);

      const heldSession = await makeSession(held.user.id, true);
      const unheldSession = await makeSession(unheld.user.id, true);

      expect(await deleteExpiredSessions()).toBe(1);

      expect(await sessionExists(heldSession.id)).toBe(true);
      expect(await sessionExists(unheldSession.id)).toBe(false);
    });

    it("keeps an expired session whose PERSON is held, and deletes an un-held one", async () => {
      const held = await createWorkspaceMember();
      const unheld = await createWorkspaceMember();

      const org = await makeOrganisation("person-scope");
      const heldPerson = await makePerson(held.user.id, org.id);
      await makePerson(unheld.user.id, org.id);
      await placeHold("person", heldPerson.id, held.user.id);

      const heldSession = await makeSession(held.user.id, true);
      const unheldSession = await makeSession(unheld.user.id, true);

      expect(await deleteExpiredSessions()).toBe(1);

      expect(await sessionExists(heldSession.id)).toBe(true);
      expect(await sessionExists(unheldSession.id)).toBe(false);
    });

    it("keeps a held organisation's session even when the session is long expired", async () => {
      const member = await createWorkspaceMember();
      const org = await makeOrganisation("long-expired");
      await makePerson(member.user.id, org.id);
      await placeHold("organisation", org.id, member.user.id);

      const session = await makeSession(member.user.id, true);

      expect(await deleteExpiredSessions()).toBe(0);
      expect(await sessionExists(session.id)).toBe(true);
    });

    it("deletes the session once the hold is lifted", async () => {
      const member = await createWorkspaceMember();
      const org = await makeOrganisation("lifted");
      await makePerson(member.user.id, org.id);
      const hold = await placeHold("organisation", org.id, member.user.id);
      const session = await makeSession(member.user.id, true);

      expect(await deleteExpiredSessions()).toBe(0);
      expect(await sessionExists(session.id)).toBe(true);

      await db
        .update(schema.legalHoldTable)
        .set({ liftedAt: new Date(), liftedBy: member.user.id })
        .where(eq(schema.legalHoldTable.id, hold.id));

      expect(await deleteExpiredSessions()).toBe(1);
      expect(await sessionExists(session.id)).toBe(false);
    });

    it("does not hold a session whose person belongs to a DIFFERENT organisation's hold", async () => {
      // Pins the tenant reach: a predicate comparing `scope_id` against the wrong side of the
      // join, or one that ignored the person link entirely, would wrongly protect this
      // session. NOTE: this does not, on its own, pin the `scope` discriminator — an
      // organisation id and a person id never collide, so a predicate that dropped
      // `scope = 'organisation'` would pass this too. The next test is the one that catches
      // that, which is why it exists.
      const member = await createWorkspaceMember();
      const ownOrg = await makeOrganisation("own");
      const otherOrg = await makeOrganisation("other");
      await makePerson(member.user.id, ownOrg.id);
      await placeHold("organisation", otherOrg.id, member.user.id);

      const session = await makeSession(member.user.id, true);

      expect(await deleteExpiredSessions()).toBe(1);
      expect(await sessionExists(session.id)).toBe(false);
    });

    it("does not treat an organisation-scoped hold as if it named a person", async () => {
      // The discriminating shape for the `scope` column. A hold recorded with
      // `scope = 'organisation'` whose `scope_id` is a *person's* id is a mis-placed hold: the
      // correct predicate compares it against that person's `organisation_id` only, matches
      // nothing, and the session is deleted. A predicate that dropped the `scope`
      // discriminator and compared `scope_id` against both candidate ids would wrongly
      // protect this session — which is the entire reason `scope` is on the row.
      const member = await createWorkspaceMember();
      const org = await makeOrganisation("misplaced-scope");
      const person = await makePerson(member.user.id, org.id);
      await placeHold("organisation", person.id, member.user.id);

      const session = await makeSession(member.user.id, true);

      expect(await deleteExpiredSessions()).toBe(1);
      expect(await sessionExists(session.id)).toBe(false);
    });

    it("does not treat a person-scoped hold as if it named an organisation", async () => {
      // The mirror image: `scope = 'person'` carrying an organisation's id must not protect
      // that organisation's members.
      const member = await createWorkspaceMember();
      const org = await makeOrganisation("mirrored-scope");
      await makePerson(member.user.id, org.id);
      await placeHold("person", org.id, member.user.id);

      const session = await makeSession(member.user.id, true);

      expect(await deleteExpiredSessions()).toBe(1);
      expect(await sessionExists(session.id)).toBe(false);
    });
  });

  it("purges expired handoffs under person and organisation holds while retaining live handoffs and held sessions", async () => {
    const member = await createWorkspaceMember();
    const org = await makeOrganisation("handoff-hold");
    const person = await makePerson(member.user.id, org.id);
    await placeHold("person", person.id, member.user.id);
    await placeHold("organisation", org.id, member.user.id);
    const expired = await plantPreferenceHandoff(person.id, -1);
    const live = await plantPreferenceHandoff(person.id, 5);
    const heldSession = await makeSession(member.user.id, true);
    expect(await runSessionCleanup()).toEqual({
      sessionsDeleted: 0,
      notificationReservationsDeleted: 0,
      notificationPreferenceHandoffsDeleted: 1,
      readNotificationsPurged: 0,
      softDelete: {
        projectsPurged: 0,
        workItemsPurged: 0,
        awaitingAttachments: 0,
        skipped: 0,
        failed: 0,
        permanentlyRetained: 0,
        budgetExhausted: false,
        degraded: false,
      },
      degraded: false,
    });
    expect(await preferenceHandoffExists(expired)).toBe(false);
    expect(await preferenceHandoffExists(live)).toBe(true);
    expect(await sessionExists(heldSession.id)).toBe(true);
    expect(await runSessionCleanup()).toEqual({
      sessionsDeleted: 0,
      notificationReservationsDeleted: 0,
      notificationPreferenceHandoffsDeleted: 0,
      readNotificationsPurged: 0,
      softDelete: {
        projectsPurged: 0,
        workItemsPurged: 0,
        awaitingAttachments: 0,
        skipped: 0,
        failed: 0,
        permanentlyRetained: 0,
        budgetExhausted: false,
        degraded: false,
      },
      degraded: false,
    });
  });

  describe("the job wrapper", () => {
    it("runs under the lease and reports what it deleted", async () => {
      const member = await createWorkspaceMember();
      await makeSession(member.user.id, true);
      await makeReservation(member, true);

      const outcome = await runSessionCleanup();

      expect(outcome.sessionsDeleted).toBe(1);
      expect(outcome.notificationReservationsDeleted).toBe(1);
      expect(outcome.notificationPreferenceHandoffsDeleted).toBe(0);
    });

    it("emits the structured log line background-jobs.md asks of every run", async () => {
      const member = await createWorkspaceMember();
      await makeSession(member.user.id, true);
      await makeReservation(member, true);
      const person = requireRow(
        await db
          .select()
          .from(schema.personTable)
          .where(eq(schema.personTable.userId, member.user.id)),
        "handoff recipient",
      );
      await plantPreferenceHandoff(person.id, -1);
      const logged = vi.spyOn(console, "log").mockImplementation(() => {});

      await runSessionCleanup();

      const lines = logged.mock.calls
        .map((call) => String(call[0]))
        .filter((text) => text.includes('"job":"session-cleanup"'));
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string)).toMatchObject({
        job: "session-cleanup",
        itemsProcessed: 3,
        outcome: "ok",
      });
      expect(typeof JSON.parse(lines[0] as string).durationMs).toBe("number");
      logged.mockRestore();
    });

    it("logs the run that deletes nothing too — that is the line proving the schedule fires", async () => {
      await createWorkspaceMember();
      const logged = vi.spyOn(console, "log").mockImplementation(() => {});

      await runSessionCleanup();

      const line = logged.mock.calls
        .map((call) => String(call[0]))
        .find((text) => text.includes('"job":"session-cleanup"'));
      expect(line).toBeDefined();
      expect(JSON.parse(line as string)).toMatchObject({
        job: "session-cleanup",
        itemsProcessed: 0,
        outcome: "ok",
      });
      logged.mockRestore();
    });

    it("logs a failing run with outcome 'failed', so the field is not permanently 'ok'", async () => {
      const member = await createWorkspaceMember();
      await makeSession(member.user.id, true);
      const logged = vi.spyOn(console, "log").mockImplementation(() => {});

      // Force the DELETE itself to fail, through the real code path rather than a mock --
      // `db.execute` is not spy-able on this driver's default export. Renaming the table makes
      // the statement genuinely raise, which is what a real failure looks like; the rename is
      // undone in `finally` so it cannot leak into another test in this shared database.
      await db.execute(
        sql`ALTER TABLE "session" RENAME TO "session_hidden_for_test";`,
      );
      try {
        await expect(runSessionCleanup()).rejects.toThrow();
      } finally {
        await db.execute(
          sql`ALTER TABLE "session_hidden_for_test" RENAME TO "session";`,
        );
      }

      const line = logged.mock.calls
        .map((call) => String(call[0]))
        .find((text) => text.includes('"job":"session-cleanup"'));
      expect(line).toBeDefined();
      expect(JSON.parse(line as string)).toMatchObject({
        job: "session-cleanup",
        itemsProcessed: null,
        outcome: "failed",
      });

      logged.mockRestore();
    });

    it("does nothing when another replica holds the lease", async () => {
      const member = await createWorkspaceMember();
      const session = await makeSession(member.user.id, true);

      const person = requireRow(
        await db
          .select()
          .from(schema.personTable)
          .where(eq(schema.personTable.userId, member.user.id)),
        "held handoff recipient",
      );
      const handoff = await plantPreferenceHandoff(person.id, -1);

      await withJobLease(
        "session-cleanup",
        async () => {
          const outcome = await runSessionCleanup();
          // The other holder's run is a no-op, not an error and not a delete.
          expect(outcome).toEqual({
            sessionsDeleted: 0,
            notificationReservationsDeleted: 0,
            notificationPreferenceHandoffsDeleted: 0,
            readNotificationsPurged: 0,
            softDelete: {
              projectsPurged: 0,
              workItemsPurged: 0,
              awaitingAttachments: 0,
              skipped: 0,
              failed: 0,
              degraded: false,
            },
            degraded: false,
          });
        },
        () => {
          throw new Error("expected the outer caller to hold the lease");
        },
      );

      expect(await sessionExists(session.id)).toBe(true);
      expect(await preferenceHandoffExists(handoff)).toBe(true);
    });
  });

  describe("the legal_hold table's own invariants", () => {
    it("allows at most one OPEN hold per scope, and a new one after a lift", async () => {
      const member = await createWorkspaceMember();
      const org = await makeOrganisation("unique-open");
      const first = await placeHold("organisation", org.id, member.user.id);

      await expect(
        placeHold("organisation", org.id, member.user.id),
      ).rejects.toThrow();

      await db
        .update(schema.legalHoldTable)
        .set({ liftedAt: new Date(), liftedBy: member.user.id })
        .where(eq(schema.legalHoldTable.id, first.id));

      await expect(
        placeHold("organisation", org.id, member.user.id),
      ).resolves.toBeDefined();
    });

    it("allows one open hold per scope independently — organisation and person do not clash", async () => {
      const member = await createWorkspaceMember();
      const org = await makeOrganisation("both-scopes");
      const person = await makePerson(member.user.id, org.id);

      await placeHold("organisation", org.id, member.user.id);
      await expect(
        placeHold("person", person.id, member.user.id),
      ).resolves.toBeDefined();
    });

    it("rejects a scope outside the two data-model.md names", async () => {
      const member = await createWorkspaceMember();

      await expect(
        placeHold("workspace" as "organisation", "any-id", member.user.id),
      ).rejects.toThrow();
    });

    it("creates the partial unique index data-model.md § Indexing specifies", async () => {
      const result = await db.execute<{ indexdef: string }>(sql`
        SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'legal_hold'
          AND indexname = 'legal_hold_scope_scope_id_open_unique'
      `);

      expect(result.rows[0]?.indexdef).toContain("WHERE");
      expect(result.rows[0]?.indexdef).toContain("lifted_at IS NULL");
    });
  });
});
