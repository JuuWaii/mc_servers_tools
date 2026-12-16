import { useCallback, useSyncExternalStore } from "react";
import type { ApiClient } from "../api/client";

// One store per operation. The keys are weak, and the only value kept while
// nobody is watching is the deadline. Expiry never starts a network call.
export function createReadWait() {
  type Pause = { until: number; listeners: Set<() => void>; timer?: ReturnType<typeof setTimeout> };
  const pauses = new WeakMap<ApiClient, Pause>();

  function pauseFor(api: ApiClient) {
    let pause = pauses.get(api);
    if (!pause) {
      pause = { until: 0, listeners: new Set() };
      pauses.set(api, pause);
    }
    return pause;
  }

  function schedule(pause: Pause) {
    clearTimeout(pause.timer);
    if (!pause.listeners.size || !pause.until) return;
    const left = pause.until - Date.now();
    if (left > 0) {
      pause.timer = setTimeout(() => schedule(pause), Math.min(left, 2_147_483_647));
    } else {
      pause.until = 0;
      pause.listeners.forEach(update => update());
    }
  }

  function cooldown(api: ApiClient) {
    const deadline = pauses.get(api)?.until ?? 0;
    return deadline > Date.now() ? deadline : 0;
  }

  function useWait(api: ApiClient) {
    const subscribe = useCallback((update: () => void) => {
      const pause = pauseFor(api);
      pause.listeners.add(update);
      schedule(pause);
      return () => {
        pause.listeners.delete(update);
        if (!pause.listeners.size) clearTimeout(pause.timer);
      };
    }, [api]);
    return useSyncExternalStore(subscribe, () => cooldown(api));
  }

  function remember(api: ApiClient, wait: number) {
    if (!Number.isFinite(wait) || wait <= 0) return;
    const pause = pauseFor(api);
    pause.until = Math.max(pause.until, Math.min(8.64e15, Date.now() + wait));
    schedule(pause);
    pause.listeners.forEach(update => update());
  }

  return { cooldown, remember, useWait };
}

export function retryTime(until: number) {
  if (until - Date.now() > 86_400_000) return "需要等待超过一天，请稍后再试。";
  const time = new Date(Math.ceil(until / 1000) * 1000);
  const day = time.toDateString() === new Date().toDateString() ? "" : "明天 ";
  return "请在 " + day + time.toLocaleTimeString("zh-CN", { hour12: false }) + " 后手动重试。";
}
