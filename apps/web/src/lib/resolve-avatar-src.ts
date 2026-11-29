import { getApiUrl } from "@/fetchers/get-api-url";

// Matches LOCAL_AVATAR_URL in apps/api/src/user/avatar.ts.
const LOCAL_AVATAR = /^\/api\/user\/avatar\/[A-Za-z0-9_-]+$/;
// In-browser upload previews.
const INLINE = /^(blob:|data:image\/)/;

/** Allow-list, not a prefix check: legacy provider URLs and odd forms show initials (undefined). */
export function resolveAvatarSrc(src: string | undefined) {
  if (!src) return src;
  if (LOCAL_AVATAR.test(src)) return getApiUrl(src.slice("/api/".length));
  return INLINE.test(src) ? src : undefined;
}

export default resolveAvatarSrc;
