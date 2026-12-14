import { useCallback, useEffect, useRef, useState } from "react";

function normalizeSeconds(duration: number): number {
  return Number.isFinite(duration) && duration > 0 ? Math.ceil(duration) : 0;
}

// Recalculate from the deadline when the browser resumes a background tab.
export function useOtpCooldown(initialSeconds = 0) {
  const initial = normalizeSeconds(initialSeconds);
  const [seconds, setSeconds] = useState(initial);
  const [deadline, setDeadline] = useState(() =>
    initial ? Date.now() + initial * 1000 : 0,
  );
  const deadlineRef = useRef(deadline);

  useEffect(() => {
    if (!deadline) return;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setSeconds(left);
      if (!left) {
        deadlineRef.current = 0;
        setDeadline(0);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [deadline]);

  const setCooldown = useCallback((duration: number) => {
    const normalized = normalizeSeconds(duration);
    const nextDeadline = normalized ? Date.now() + normalized * 1000 : 0;
    deadlineRef.current = nextDeadline;
    setSeconds(normalized);
    setDeadline(nextDeadline);
  }, []);

  const getRemainingSeconds = useCallback(() => {
    const remaining = deadlineRef.current - Date.now();
    if (remaining <= 0) {
      deadlineRef.current = 0;
      return 0;
    }
    return Math.ceil(remaining / 1000);
  }, []);

  return [seconds, setCooldown, getRemainingSeconds] as const;
}
