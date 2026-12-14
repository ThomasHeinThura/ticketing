import { useEffect, useState } from "react";

// Recalculate from the deadline when the browser resumes a background tab.
export function useOtpCooldown(initialSeconds = 0) {
  const [seconds, setSeconds] = useState(initialSeconds);
  const [deadline, setDeadline] = useState(() =>
    initialSeconds ? Date.now() + initialSeconds * 1000 : 0,
  );
  useEffect(() => {
    if (!deadline) return;
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setSeconds(left);
      if (!left) setDeadline(0);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [deadline]);
  return [
    seconds,
    (duration: number) => {
      setSeconds(duration);
      setDeadline(duration ? Date.now() + duration * 1000 : 0);
    },
  ] as const;
}
