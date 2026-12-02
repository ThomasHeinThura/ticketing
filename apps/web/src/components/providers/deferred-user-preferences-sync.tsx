import { lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import { afterPrimaryContent } from "@/lib/after-primary-content";

// The sync pulls the settings fetcher, query hook, write queue and reconcile logic into
// whatever chunk loads it. It never affects the first paint (the persisted store already
// supplies the cached density synchronously), so it is kept out of the entry chunk and only
// starts once primary content has painted and the browser is idle.
//
// A failed chunk load (a stale hashed chunk after a deploy, or a network blip) must not reach
// the app error boundary: the sync is a background reconcile, so on failure it renders
// nothing and the cached density stays in place.
export function loadUserPreferencesSync(
  importer: () => Promise<{
    UserPreferencesSync: () => ReactNode;
  }> = () => import("./user-preferences-sync"),
): Promise<{ default: () => ReactNode }> {
  return importer().then(
    (module) => ({ default: module.UserPreferencesSync }),
    () => ({ default: () => null }),
  );
}

const UserPreferencesSync = lazy(() => loadUserPreferencesSync());

/** Mounts `UserPreferencesSync` after `afterPrimaryContent` so its chunks and settings fetch do not compete with the work list or board's first paint (G11). */
export function DeferredUserPreferencesSync() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const abort = new AbortController();
    void afterPrimaryContent({ signal: abort.signal }).then(
      () => {
        if (!cancelled) setReady(true);
      },
      () => {},
    );
    return () => {
      cancelled = true;
      abort.abort();
    };
  }, []);

  if (!ready) return null;
  return (
    <Suspense fallback={null}>
      <UserPreferencesSync />
    </Suspense>
  );
}
