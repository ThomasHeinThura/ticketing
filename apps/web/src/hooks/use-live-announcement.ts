import { useCallback, useEffect, useRef, useState } from "react";

/** Polite live-region text whose re-announcement timer never fires after unmount. */
export function useLiveAnnouncement(): [string, (message: string) => void] {
  const [liveMessage, setLiveMessage] = useState("");
  const timeoutRef = useRef(0);

  const announce = useCallback((message: string) => {
    // Re-announcing the same words needs a content change; clear first, then set.
    window.clearTimeout(timeoutRef.current);
    setLiveMessage("");
    timeoutRef.current = window.setTimeout(() => setLiveMessage(message), 30);
  }, []);

  useEffect(() => () => window.clearTimeout(timeoutRef.current), []);

  return [liveMessage, announce];
}
