import { useCallback, useEffect, useMemo, useRef, useState, type DependencyList } from "react";
import type { AsyncState } from "./hooks";

const INITIAL: AsyncState<never> = { status: "loading", data: null, error: null, loadedAtMs: null };

interface Options<T> {
  enabled?: boolean;
  interval?: number | ((state: AsyncState<T>) => number | undefined);
}

/** Read-only snapshots. Visibility pauses the timer and lets an issued read settle.
 * A new query or unmount aborts the old read and ignores any late result. */
export function useVisibleRead<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList,
  { enabled = true, interval }: Options<T> = {},
): [AsyncState<T>, () => void] {
  // Isolate the displayed result too, including changes to filters and cursors.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const key = useMemo(() => ({}), [enabled, ...deps]);
  const [snapshot, setSnapshot] = useState<{ key: object; state: AsyncState<T> }>();
  const intervalRef = useRef(interval);
  intervalRef.current = interval;
  const readNow = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let state: AsyncState<T> = INITIAL;
    let timer: number | undefined;
    let reading = false;
    let queued = false;

    function schedule() {
      const interval = intervalRef.current;
      const ms = typeof interval === "function" ? interval(state) : interval;
      if (ms !== undefined && !document.hidden) timer = window.setTimeout(() => void read(), ms);
    }

    async function read(invalidate = false) {
      if (document.hidden || controller.signal.aborted) return;
      if (reading) {
        // A manual refresh or a completed mutation may need a newer snapshot.
        queued ||= invalidate;
        return;
      }
      window.clearTimeout(timer);
      reading = true;
      // A missing snapshot already renders INITIAL. Clear any previous key
      // without scheduling another render for every newly mounted read.
      setSnapshot(state === INITIAL ? undefined : { key, state: { ...state, status: "loading", error: null } });
      let result: AsyncState<T>;
      try {
        const data = await load(controller.signal);
        result = { status: "success", data, error: null, loadedAtMs: Date.now() };
      } catch (error) {
        result = { status: "error", data: null, error, loadedAtMs: null };
      }
      reading = false;
      if (controller.signal.aborted) return;
      const refresh = queued;
      queued = false;
      if (refresh && !document.hidden) {
        void read();
        return;
      }
      state = result;
      setSnapshot({ key, state });
      schedule();
    }

    function onVisibility() {
      if (document.hidden) window.clearTimeout(timer);
      // A request that crossed the visibility boundary may predate changes
      // on the server. Queue one fresh read behind it rather than racing it.
      else void read(true);
    }

    readNow.current = () => void read(true);
    document.addEventListener("visibilitychange", onVisibility);
    void read();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearTimeout(timer);
      readNow.current = undefined;
      controller.abort();
    };
  // The loader is captured with its query key so an old timer cannot read a new target.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key]);

  const reload = useCallback(() => readNow.current?.(), []);
  return [snapshot?.key === key ? snapshot.state : INITIAL, reload];
}
