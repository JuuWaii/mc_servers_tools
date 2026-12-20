// 数据 hooks：useAsync 负责加载/错误/重试；useLiveEvents 负责 fetch-SSE 连接与重连。
// 不用任何全局 store，避免为演示引入状态库；服务端数据永远以请求/事件为准。
import { useCallback, useEffect, useRef, useState } from "react";
import type { DependencyList } from "react";
import { SseClient } from "../api/sse";
import type { SseStatus } from "../api/sse";
import type { SseEventPayload } from "../api/types";

export interface AsyncState<T> {
  status: "loading" | "success" | "error";
  data: T | null;
  error: unknown;
  /** 最近一次成功加载时间（用于「数据已过期」判断） */
  loadedAtMs: number | null;
}

export function useAsync<T>(loader: () => Promise<T>, deps: DependencyList): [AsyncState<T>, () => void] {
  const [state, setState] = useState<AsyncState<T>>({ status: "loading", data: null, error: null, loadedAtMs: null });
  const [tick, setTick] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  useEffect(() => {
    let cancelled = false;
    setState(current => current.status === "loading" ? current : { ...current, status: "loading", error: null });
    loaderRef
      .current()
      .then((data) => {
        if (!cancelled) setState({ status: "success", data, error: null, loadedAtMs: Date.now() });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: "error", data: null, error, loadedAtMs: null });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  return [state, reload];
}

export interface LiveEventsState {
  status: SseStatus;
  attempt: number;
  error: string | null;
  lastSeq: number | null;
}

export function useLiveEvents(options: {
  enabled: boolean;
  url?: string;
  token?: string | null;
  onEvent: (event: SseEventPayload) => void;
  onDownloads?: (reading: unknown) => void;
  onStreamReset: (firstSeq: number | null) => void;
  onReconnectWithoutCursor?: () => void;
  baseDelayMs?: number;
}): LiveEventsState & { retry: () => void } {
  const { enabled, url = "/api/v1/events", baseDelayMs = 1000, token = null } = options;
  const [state, setState] = useState<LiveEventsState>({ status: "idle", attempt: 0, error: null, lastSeq: null });
  const subscription = useRef<SseClient | null>(null);
  const callbacks = useRef(options);
  callbacks.current = options;

  useEffect(() => {
    if (!enabled) {
      setState({ status: "idle", attempt: 0, error: null, lastSeq: null });
      return;
    }
    setState({ status: "connecting", attempt: 0, error: null, lastSeq: null });
    let reconnecting = false;
    const client = new SseClient({
      url,
      baseDelayMs,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      onMessage: (message) => {
        if (message.event === "downloads.summary") {
          // These frames carry no event id or replay cursor.
          let value: unknown = null;
          if (message.id === null) {
            try { value = JSON.parse(message.data); } catch { /* discard stale metrics */ }
          }
          callbacks.current.onDownloads?.(value);
          return;
        }
        if (message.event === "stream.dropped") {
          callbacks.current.onStreamReset(null);
          return;
        }
        let seq = message.id ? Number(message.id) : NaN;
        try {
          const payload = JSON.parse(message.data) as SseEventPayload;
          if (typeof payload === "object" && payload !== null) {
            if (typeof payload.seq === "number") seq = payload.seq;
            callbacks.current.onEvent(payload);
          }
        } catch {
          // 载荷不完整时仍可显示事件编号。
        }
        if (Number.isSafeInteger(seq)) setState(current => current.lastSeq === seq ? current : { ...current, lastSeq: seq });
      },
      onStatus: (status, detail) => {
        if (status !== "connected") callbacks.current.onDownloads?.(null);
        // A quiet filtered stream may have no ID yet. Without a cursor,
        // changes lost from the replay ring cannot trigger stream.reset.
        if (status === "reconnecting") reconnecting = true;
        if (status === "connected" && reconnecting && (!client.currentLastEventId || client.currentLastEventId === "0")) {
          callbacks.current.onReconnectWithoutCursor?.();
        }
        setState((current) => ({
          ...current,
          status,
          attempt: detail?.attempt ?? current.attempt,
          error: detail?.error ?? null,
        }));
      },
      onStreamReset: (firstSeq) => {
        callbacks.current.onStreamReset(firstSeq);
      },
    });
    subscription.current = client;
    client.start();
    return () => {
      subscription.current = null;
      client.stop();
    };
  }, [enabled, url, baseDelayMs, token]);

  return { ...state, retry: () => subscription.current?.retryNow() };
}
