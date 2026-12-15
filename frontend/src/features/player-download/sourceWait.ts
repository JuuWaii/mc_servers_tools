import { useCallback, useEffect, useState } from "react";
import { duration } from "./meter";

// All files on this page use the same CDN. Share a visible Retry-After across
// batches and re-selection. Reaching the deadline never starts a request.
export function useSourceWait() {
  const [deadline, setDeadline] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const defer = useCallback((until: number) => {
    if (Number.isSafeInteger(until) && until > Date.now()) {
      setDeadline(previous => Math.max(previous, until));
    }
  }, []);

  useEffect(() => {
    if (!deadline) return;
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      clearTimeout(timer);
      const ms = deadline - Date.now();
      if (ms <= 0) {
        setRemaining(0);
        setDeadline(value => value === deadline ? 0 : value);
        return;
      }
      setRemaining(Math.ceil(ms / 1000));
      // Longer waits use rounded minutes. Wake at a change in displayed time.
      const interval = ms > 60000 ? 60000 : 1000;
      timer = setTimeout(refresh, ms % interval || interval);
    }
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [deadline]);

  return { defer, waiting: deadline > 0, time: remaining ? duration(remaining) : "" };
}
