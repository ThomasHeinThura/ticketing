import { createHash, randomBytes } from "node:crypto";

export type TokenPrefix = "tdo_" | "tdr_" | "tdc_";

/** sha256, unpadded base64url: the only form of a token that is ever stored. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

/** An opaque token of 256 random bits. `hash` is what the database keeps. */
export function generateToken(prefix: TokenPrefix): {
  token: string;
  hash: string;
} {
  const token = `${prefix}${randomBytes(32).toString("base64url")}`;
  return { token, hash: hashToken(token) };
}
