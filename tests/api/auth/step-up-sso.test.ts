import { describe, expect, it } from "vitest";
import {
  hasMappedFreshUpstreamMfa,
  isFreshSignedAuthTime,
  isFreshSignedIssuedAt,
  isFreshSignedStepUpTimestamp,
  parseSsoStepUpTimestampSource,
  readSignedAuthTime,
  readSignedStepUpTimestamp,
  type SsoStepUpTimestampSource,
} from "../../../apps/api/src/auth/step-up-sso";

describe("SSO step-up signed authentication time", () => {
  const challengeCreatedAt = new Date("2026-10-25T10:00:00.000Z");
  const callbackReceivedAt = new Date("2026-10-25T10:04:00.000Z");

  it("accepts the exact challenge and callback skew boundaries", () => {
    expect(
      isFreshSignedAuthTime({
        authTime: new Date(challengeCreatedAt.getTime() - 60_000),
        challengeCreatedAt,
        callbackReceivedAt,
      }),
    ).toBe(true);
    expect(
      isFreshSignedAuthTime({
        authTime: new Date(callbackReceivedAt.getTime() + 60_000),
        challengeCreatedAt,
        callbackReceivedAt,
      }),
    ).toBe(true);
  });

  it("rejects stale, future, and malformed signed auth_time claims", () => {
    expect(
      isFreshSignedAuthTime({
        authTime: new Date(challengeCreatedAt.getTime() - 60_001),
        challengeCreatedAt,
        callbackReceivedAt,
      }),
    ).toBe(false);
    expect(
      isFreshSignedAuthTime({
        authTime: new Date(callbackReceivedAt.getTime() + 60_001),
        challengeCreatedAt,
        callbackReceivedAt,
      }),
    ).toBe(false);
    expect(readSignedAuthTime({})).toBeNull();
    expect(readSignedAuthTime({ auth_time: "1792922400" })).toBeNull();
    expect(readSignedAuthTime({ auth_time: Number.NaN })).toBeNull();
    expect(readSignedAuthTime({ auth_time: 1.5 })).toBeNull();
  });

  it("does not treat static or arbitrary provider MFA claims as mapped evidence", () => {
    expect(
      hasMappedFreshUpstreamMfa({ amr: ["mfa"], acr: "urn:example:mfa" }),
    ).toBe(false);
  });
});

describe("SSO step-up Entra backdated iat and fallback timestamp", () => {
  const createdSec = 1_792_922_400; // 2026-10-25T10:00:00Z
  const challengeCreatedAt = new Date(createdSec * 1000);
  const immediateCallbackAt = new Date((createdSec + 3) * 1000);
  const delayedCallbackAt = new Date((createdSec + 4 * 60) * 1000);

  it("prefers fresh signed auth_time and tags its source", () => {
    const result = readSignedStepUpTimestamp(
      { auth_time: createdSec, iat: createdSec - 300 },
      { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
    );
    expect(result).toEqual({
      timestamp: new Date(createdSec * 1000),
      source: "auth_time",
    });
  });

  it("accepts Entra -5 min backdated iat and exact -6 min boundary when auth_time is omitted", () => {
    expect(
      readSignedStepUpTimestamp(
        { iat: createdSec - 300 },
        { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
      ),
    ).toEqual({
      timestamp: new Date((createdSec - 300) * 1000),
      source: "iat",
    });
    expect(
      readSignedStepUpTimestamp(
        { iat: createdSec - 360 },
        { challengeCreatedAt, callbackReceivedAt: challengeCreatedAt },
      ),
    ).toEqual({
      timestamp: new Date((createdSec - 360) * 1000),
      source: "iat",
    });
  });

  it("rejects stale (-361s) or future (+61s) iat when auth_time is omitted", () => {
    expect(
      readSignedStepUpTimestamp(
        { iat: createdSec - 361 },
        { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
      ),
    ).toBeNull();
    expect(
      readSignedStepUpTimestamp(
        { iat: createdSec + 3 + 61 },
        { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
      ),
    ).toBeNull();
  });

  it("falls back to fresh backdated iat when auth_time reflects an earlier Entra session", () => {
    expect(
      readSignedStepUpTimestamp(
        { auth_time: createdSec - 30 * 60, iat: createdSec - 300 },
        { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
      ),
    ).toEqual({
      timestamp: new Date((createdSec - 300) * 1000),
      source: "iat",
    });
    expect(
      readSignedStepUpTimestamp(
        { auth_time: createdSec - 30 * 60, iat: createdSec - 361 },
        { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
      ),
    ).toBeNull();
  });

  it("fails closed for future or malformed auth_time even when iat is fresh", () => {
    expect(
      readSignedStepUpTimestamp(
        { auth_time: createdSec + 3 + 61, iat: createdSec },
        { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
      ),
    ).toBeNull();
    expect(
      readSignedStepUpTimestamp(
        { auth_time: "bad", iat: createdSec },
        { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
      ),
    ).toBeNull();
    expect(
      readSignedStepUpTimestamp(
        { auth_time: Number.NaN, iat: createdSec },
        { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
      ),
    ).toBeNull();
    expect(
      readSignedStepUpTimestamp(
        { auth_time: 1.5, iat: createdSec },
        { challengeCreatedAt, callbackReceivedAt: immediateCallbackAt },
      ),
    ).toBeNull();
  });

  it("enforces exact callbackReceivedAt - issuedAt boundaries and source-specific windows", () => {
    expect(
      isFreshSignedIssuedAt({
        issuedAt: new Date(delayedCallbackAt.getTime() - 360_000),
        challengeCreatedAt,
        callbackReceivedAt: delayedCallbackAt,
      }),
    ).toBe(true);
    expect(
      isFreshSignedIssuedAt({
        issuedAt: new Date(delayedCallbackAt.getTime() - 360_001),
        challengeCreatedAt,
        callbackReceivedAt: delayedCallbackAt,
      }),
    ).toBe(false);
    expect(
      isFreshSignedIssuedAt({
        issuedAt: challengeCreatedAt,
        challengeCreatedAt,
        callbackReceivedAt: new Date(challengeCreatedAt.getTime() - 60_001),
      }),
    ).toBe(false);
    expect(
      isFreshSignedStepUpTimestamp({
        timestamp: new Date(challengeCreatedAt.getTime() - 300_000),
        source: "iat",
        challengeCreatedAt,
        callbackReceivedAt: immediateCallbackAt,
      }),
    ).toBe(true);
    expect(
      isFreshSignedStepUpTimestamp({
        timestamp: new Date(challengeCreatedAt.getTime() - 300_000),
        source: "auth_time",
        challengeCreatedAt,
        callbackReceivedAt: immediateCallbackAt,
      }),
    ).toBe(false);
    expect(
      isFreshSignedStepUpTimestamp({
        timestamp: challengeCreatedAt,
        source: "other" as SsoStepUpTimestampSource,
        challengeCreatedAt,
        callbackReceivedAt: immediateCallbackAt,
      }),
    ).toBe(false);
    expect(parseSsoStepUpTimestampSource(undefined)).toBe("auth_time");
    expect(parseSsoStepUpTimestampSource("auth_time")).toBe("auth_time");
    expect(parseSsoStepUpTimestampSource("iat")).toBe("iat");
    expect(parseSsoStepUpTimestampSource("other")).toBeNull();
    expect(parseSsoStepUpTimestampSource(null)).toBeNull();
    expect(parseSsoStepUpTimestampSource(123)).toBeNull();
  });
});
