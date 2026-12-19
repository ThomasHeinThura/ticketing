/** Config keys that carry bulky file contents; never echoed back, only their size. */
export const INLINE_TEXT_KEYS = [
  "csvText",
  "exportText",
  "bundleText",
] as const;
export const SECRET_LIKE_KEY =
  /(?:secret|token|password|credential|api[-_]?key|authorization)/iu;

/**
 * Connection config as returned to a client: no credential, no secret-looking key, and no inline file
 * contents (a 5 MiB CSV would otherwise be sent back on every listing). `inline` says what is stored.
 */
export function redactSourceConfig(config: Record<string, unknown>) {
  const safe: Record<string, unknown> = {};
  const inline: Record<string, { bytes: number }> = {};
  for (const [key, value] of Object.entries(config)) {
    if ((INLINE_TEXT_KEYS as readonly string[]).includes(key)) {
      if (typeof value === "string")
        inline[key] = { bytes: Buffer.byteLength(value, "utf8") };
      continue;
    }
    if (SECRET_LIKE_KEY.test(key)) continue;
    safe[key] = value;
  }
  return { config: safe, inline };
}
