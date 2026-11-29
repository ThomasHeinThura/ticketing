import { createHash, timingSafeEqual } from "node:crypto";

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/u;
const CHALLENGE = /^[A-Za-z0-9\-_]{43}$/u;

/** A syntactically valid S256 challenge (base64url of a sha256 digest). */
export function isS256Challenge(challenge: string): boolean {
  return CHALLENGE.test(challenge);
}

/** RFC 7636 S256: base64url(sha256(verifier)) equals the challenge, in constant time. */
export function verifyS256(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier) || !isS256Challenge(challenge)) return false;
  const expected = createHash("sha256").update(verifier).digest("base64url");
  return timingSafeEqual(Buffer.from(expected), Buffer.from(challenge));
}
