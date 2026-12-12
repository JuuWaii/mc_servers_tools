import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { OperationRecord } from "../../api/types";
import { Button, ErrorState } from "../../components/primitives";
import { downloading, transferText, useDownloadPoll } from "./downloadTracking";

const PHASES: Record<string, string> = {
  running: "等待处理", discover: "核对官方发行包", resolve: "核对官方构建", download: "下载与校验",
  copy: "复核归档 SHA-256", preflight: "检查归档", extract: "解包 Java", activate: "安装 Java", committing: "正在写入资源库",
};

export function useLibraryDownload(api: ApiClient, kind: "core.library.download" | "runtime.library.install", reportedId?: string | null, onComplete?: () => void) {
  const [operation, setOperation] = useState<OperationRecord | null>(null);
  const [operationId, setId] = useState<string>();
  const [error, setError] = useState<unknown>(null);
  const [recovered, setRecovered] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const current = operationId === operation?.id ? operation : null;
  const running = Boolean(operationId && (!current || downloading(current)));
  const java = kind === "runtime.library.install";

  useEffect(() => {
    if (reportedId) setId(reportedId);
  }, [reportedId]);

  function accept(next: OperationRecord, expectedId?: string) {
    if (!next?.id || next.kind !== kind || next.instanceId != null || (expectedId && next.id !== expectedId)) {
      throw new Error("下载任务与当前资源库不匹配");
    }
    setId(next.id);
    setOperation(previous => previous?.id === next.id && !downloading(previous) ? previous : next);
    if (next.state === "succeeded") onComplete?.();
  }
  const poll = useDownloadPoll(api, running && !busy ? operationId : undefined, next => accept(next, operationId));

  async function reconcile() {
    setBusy(true);
    setUnknown(true);
    setError(null);
    try {
      const { operationId: activeId } = java ? await api.javaLibraryOptions() : await api.listCoreLibrary();
      if (activeId) {
        setRecovered(true);
        setId(activeId);
        setOperation(null);
      } else {
        onComplete?.();
        setError(new Error("没有正在进行的下载。请先核对资源库中的文件，再决定是否重新核对版本。"));
      }
      setUnknown(false);
    } catch (caught) { setError(caught); }
    finally { setBusy(false); }
  }

  async function start(request: () => Promise<{ operation: OperationRecord }>) {
    if (running || busy || unknown || sending.current) return;
    sending.current = true;
    setError(null);
    setRecovered(false);
    setBusy(true);
    setId(undefined);
    setOperation(null);
    try {
      const { operation: next } = await request();
      accept(next);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status < 500 && !caught.code.endsWith("_BUSY")) setError(caught);
      else await reconcile();
    } finally { setBusy(false); sending.current = false; }
  }

  async function cancel() {
    if (!current?.cancellable || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { operation: next } = await api.cancelRuntimeInstall(current.id);
      accept(next, current.id);
    } catch (caught) { setError(caught); poll.retry(); }
    finally { setBusy(false); }
  }

  const status = current?.state === "succeeded" ? (java ? "Java 已安装到全局库" : "已下载并校验")
    : current?.state === "cancelled" ? "已取消下载"
    : current?.state === "failed" ? "下载任务失败"
    : running ? PHASES[current?.progress?.phase ?? "running"] ?? "处理中" : null;
  const feedback = <>
    {recovered && status ? <p className="field-hint">正在显示资源库中查到的任务，请核对完成后的版本和文件。</p> : null}
    {status ? <p role="status">{status}{running ? transferText(current?.progress) : ""}</p> : null}
    {running && current?.cancellable ? <Button variant="ghost" disabled={busy} onClick={() => void cancel()}>取消下载</Button> : null}
    {current?.state === "failed" && current.error ? <p role="alert">{current.error.message ?? current.error.code}</p> : null}
    {poll.message ? <p role="status">{poll.message}</p> : null}
    {poll.error ? <ErrorState error={poll.error} compact onRetry={poll.retry} /> : null}
    {unknown ? <p role="status">提交结果待核对，请先查询资源库下载状态。</p> : null}
    {error ? <ErrorState error={error} compact onRetry={unknown ? () => void reconcile() : undefined} /> : null}
  </>;
  function clearFeedback() {
    if (busy || running || unknown) return;
    setError(null);
    setOperation(null);
    setId(undefined);
  }
  return { busy: busy || running || unknown, feedback, start, clearFeedback };
}
