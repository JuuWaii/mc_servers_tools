import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { OperationRecord } from "../../api/types";
import { Button, ErrorState } from "../../components/primitives";

const PHASES: Record<string, string> = {
  running: "等待处理", discover: "核对官方发行包", resolve: "核对官方构建", download: "下载与校验",
  copy: "复核归档 SHA-256", preflight: "检查归档", extract: "解包 Java", activate: "安装 Java", committing: "正在写入资源库",
};
const active = (operation: OperationRecord | null) => !operation || operation.state === "queued" || operation.state === "running";

export function downloadSize(bytes: number) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

export function useLibraryDownload(api: ApiClient, kind: string, reportedId?: string | null, onComplete?: () => void) {
  const [operation, setOperation] = useState<OperationRecord | null>(null);
  const [id, setId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<unknown>(null);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const operationId = id ?? reportedId ?? undefined;
  const current = operationId === operation?.id ? operation : null;
  const running = Boolean(operationId && active(current));

  useEffect(() => {
    if (!operationId || !running) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const { operation: next } = await api.getOperation(operationId!);
        if (disposed) return;
        if (next.id !== operationId || next.kind !== kind) throw new Error("下载任务标识不匹配");
        setOperation(previous => previous?.id === next.id && !active(previous) ? previous : next);
        if (active(next)) timer = setTimeout(poll, 750);
        else if (next.state === "succeeded") onComplete?.();
      } catch (caught) {
        if (!disposed) setError(caught);
      }
    }
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [api, operationId, kind, running, retry, onComplete]);

  async function start(request: () => Promise<{ operation: OperationRecord }>) {
    if (running || busy) return;
    setError(null);
    setBusy(true);
    try {
      const { operation: next } = await request();
      if (next.kind !== kind) throw new Error("下载任务类型不匹配");
      setId(next.id);
      setOperation(next);
      if (next.state === "succeeded") onComplete?.();
    } catch (caught) { setError(caught); }
    finally { setBusy(false); }
  }

  async function cancel() {
    if (!current?.cancellable || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { operation: next } = await api.cancelRuntimeInstall(current.id);
      setOperation(next);
    } catch (caught) { setError(caught); setRetry(value => value + 1); }
    finally { setBusy(false); }
  }

  const progress = current?.progress;
  const downloaded = progress?.phase === "download" && typeof progress.done === "number";
  const status = current?.state === "succeeded" ? (kind === "runtime.library.install" ? "Java 已安装到全局库" : "已下载并校验")
    : current?.state === "cancelled" ? "已取消下载"
    : current?.state === "failed" ? "下载任务失败"
    : running ? PHASES[progress?.phase ?? "running"] ?? "处理中" : null;
  const feedback = <>
    {status ? <p role="status">{status}{downloaded ? ` · ${downloadSize(progress.done!)}${progress.total ? ` / ${downloadSize(progress.total)}` : ""}` : ""}</p> : null}
    {running && current?.cancellable ? <Button variant="ghost" disabled={busy} onClick={() => void cancel()}>取消下载</Button> : null}
    {current?.state === "failed" && current.error ? <p role="alert">{current.error.message ?? current.error.code}</p> : null}
    {error ? <ErrorState error={error} compact onRetry={running ? () => { setError(null); setRetry(value => value + 1); } : undefined} /> : null}
  </>;
  return { busy: busy || running, feedback, start };
}
