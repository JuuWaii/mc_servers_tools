import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError, NetworkError } from "../../api/errors";
import type { OperationRecord } from "../../api/types";

export function downloading(task: OperationRecord) {
  return !["succeeded", "failed", "cancelled"].includes(task.state);
}

export function downloadSize(bytes: number) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function transferText(progress: OperationRecord["progress"]) {
  if (progress?.phase !== "download" && progress?.phase !== "downloading") return "";
  const bytes = progress.bytes ?? progress.done;
  if (bytes == null) return "";
  const total = progress.total ?? 0;
  const percent = total > 0 ? ` ${Math.min(100, Math.floor(bytes * 100 / total))}%` : "";
  const size = total > 0 ? ` / ${downloadSize(total)}` : "";
  const attempt = (progress.attempt ?? 0) > 1 ? ` · 第 ${progress.attempt} 次连接` : "";
  return `${percent} · ${downloadSize(bytes)}${size}${attempt}`;
}

export function uncertainResponse(error: unknown) {
  return error instanceof NetworkError || (error instanceof ApiError && error.status >= 500)
    || (error instanceof Error && ["AbortError", "TimeoutError", "SyntaxError"].includes(error.name));
}

// Retry only status reads. A delayed response never authorizes another installation.
export function useDownloadPoll(api: ApiClient, id: string | undefined, accept: (next: OperationRecord) => void) {
  const acceptRef = useRef(accept);
  acceptRef.current = accept;
  const [attempt, setAttempt] = useState(0);
  const [issue, setIssue] = useState<{ id: string; error?: unknown } | null>(null);
  useEffect(() => {
    setIssue(null);
    if (!id) return;
    const operationId = id;
    let disposed = false;
    let failures = 0;
    let timer = setTimeout(poll, attempt ? 0 : 750);
    async function poll() {
      try {
        const { operation } = await api.getOperation(operationId);
        if (disposed) return;
        acceptRef.current(operation);
        failures = 0;
        setIssue(null);
        if (downloading(operation)) timer = setTimeout(poll, 750);
      } catch (error) {
        if (disposed) return;
        if (uncertainResponse(error) && failures < 3) {
          setIssue({ id: operationId });
          timer = setTimeout(poll, 1000 * 2 ** failures++);
        } else {
          setIssue({ id: operationId, error });
        }
      }
    }
    return () => { disposed = true; clearTimeout(timer); };
  }, [api, id, attempt]);

  const current = issue && issue.id === id ? issue : null;
  return {
    error: current?.error,
    message: current ? (current.error ? "暂时无法核对任务结果，请重试查询，避免重复提交。" : "连接中断，正在重新查询原任务…") : null,
    retry: () => setAttempt(value => value + 1),
  };
}
