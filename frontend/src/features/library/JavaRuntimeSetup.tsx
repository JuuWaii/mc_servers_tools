import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { OperationRecord, RuntimeInstallInput } from "../../api/types";
import { Button, ErrorState } from "../../components/primitives";

const INSTALL_PHASES: Record<string, string> = {
  queued: "等待安装", running: "准备安装", copy: "复制并校验归档", preflight: "检查归档",
  extract: "解压到暂存", activate: "激活 Java", done: "安装完成",
};

function installing(operation: OperationRecord | null): boolean {
  return operation?.state === "running" || operation?.state === "queued";
}

export function JavaRuntimeSetup({ api, reload }: { api: ApiClient; reload: () => void }) {
  const [javaPath, setJavaPath] = useState("");
  const [consent, setConsent] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importMessage, setImportMessage] = useState("");
  const [importError, setImportError] = useState<unknown>(null);
  const [archivePath, setArchivePath] = useState("");
  const [sha256, setSha256] = useState("");
  const [expectedMajor, setExpectedMajor] = useState("");
  const [expectedArch, setExpectedArch] = useState<RuntimeInstallInput["expectedArch"]>();
  const [submitting, setSubmitting] = useState(false);
  const [operation, setOperation] = useState<OperationRecord | null>(null);
  const [installError, setInstallError] = useState<unknown>(null);
  const [pollError, setPollError] = useState<unknown>(null);
  const [pollRetry, retryPoll] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const operationId = operation?.id;
  const operationActive = installing(operation);

  useEffect(() => {
    const id = operationId;
    if (!id || !operationActive) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;

    const poll = async () => {
      try {
        const { operation: latest } = await api.getOperation(id);
        if (disposed) return;
        if (latest.id !== id || latest.kind !== "runtime.install") throw new Error("安装任务标识不匹配");
        setOperation((current) => current?.id === id && installing(current) ? latest : current);
        if (installing(latest)) timer = setTimeout(poll, 750);
      } catch (error) {
        if (!disposed) setPollError(error);
      }
    };

    timer = setTimeout(poll, 750);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [api, operationId, operationActive, pollRetry]);

  const operationState = operation?.state;
  useEffect(() => {
    if (operationState === "succeeded") reload();
  }, [operationId, operationState, reload]);

  async function importJava() {
    setImporting(true);
    setImportMessage("");
    setImportError(null);
    try {
      const { runtime, existing } = await api.importRuntime(javaPath.trim());
      setImportMessage(`${existing ? "已登记" : "登记成功"} · ${runtime.vendor} ${runtime.version}`);
      setConsent(false);
      reload();
    } catch (error) {
      setImportError(error);
    } finally {
      setImporting(false);
    }
  }

  async function installJava() {
    setSubmitting(true);
    setOperation(null);
    setInstallError(null);
    setPollError(null);
    try {
      const { operation: started } = await api.installRuntime({
        archivePath: archivePath.trim(), sha256: sha256.trim(),
        expectedArch, expectedMajor: expectedMajor ? Number(expectedMajor) : undefined,
      });
      setOperation(started);
    } catch (error) {
      setInstallError(error);
    } finally {
      setSubmitting(false);
    }
  }

  async function cancelInstall() {
    if (!operationId) return;
    setCancelling(true);
    setInstallError(null);
    try {
      const { operation: cancelled } = await api.cancelRuntimeInstall(operationId);
      setOperation((current) => current?.id === operationId && installing(current) ? cancelled : current);
      setPollError(null);
    } catch (error) {
      setInstallError(error);
    } finally {
      setCancelling(false);
    }
  }

  const phase = operation?.progress?.phase;
  const installBusy = submitting || operationActive;
  return (
    <div className="library-disclosures">
      <details className="library-details">
        <summary>登记本机 Java</summary>
        <form className="form" onSubmit={(event) => { event.preventDefault(); if (consent && javaPath.trim() && !importing) void importJava(); }}>
          <label className="field">
            <span className="field__label">Java 可执行文件的绝对路径</span>
            <input className="field__input mono" required value={javaPath} placeholder="…/Contents/Home/bin/java"
              disabled={importing} onChange={(event) => { setJavaPath(event.target.value); setConsent(false); }} />
          </label>
          <label className="checkline">
            <input type="checkbox" checked={consent} disabled={importing} onChange={(event) => setConsent(event.target.checked)} />
            <span>允许执行一次 Java 版本和架构探测</span>
          </label>
          <Button type="submit" disabled={!consent || !javaPath.trim() || importing}>{importing ? "正在登记" : "登记 Java"}</Button>
          {importMessage ? <p role="status">{importMessage}</p> : null}
          {importError ? <ErrorState error={importError} compact /> : null}
        </form>
      </details>
      <details className="library-details">
        <summary>从本地归档安装托管 Java</summary>
        <form className="form" onSubmit={(event) => { event.preventDefault(); if (!installBusy) void installJava(); }}>
          <label className="field">
            <span className="field__label">受控下载目录内的 .tar.gz 或 .tgz 绝对路径</span>
            <input className="field__input mono" required value={archivePath} disabled={installBusy} onChange={(event) => setArchivePath(event.target.value)} />
          </label>
          <label className="field">
            <span className="field__label">发布者提供的 SHA-256</span>
            <input className="field__input mono" required pattern="[0-9a-fA-F]{64}" value={sha256} disabled={installBusy} onChange={(event) => setSha256(event.target.value)} />
          </label>
          <label className="field">
            <span className="field__label">期望 Java 主版本（可选）</span>
            <input className="field__input" type="number" min="1" step="1" value={expectedMajor} disabled={installBusy} onChange={(event) => setExpectedMajor(event.target.value)} />
          </label>
          <label className="field">
            <span className="field__label">期望架构（可选）</span>
            <select className="field__input" value={expectedArch ?? ""} disabled={installBusy} onChange={(event) => {
              const value = event.target.value;
              setExpectedArch(value === "arm64" || value === "x86_64" ? value : undefined);
            }}>
              <option value="">由实际探测记录</option>
              <option value="arm64">arm64</option>
              <option value="x86_64">x86_64</option>
            </select>
          </label>
          <Button type="submit" disabled={installBusy}>安装 Java</Button>
          {operationActive && operation?.cancellable ? (
            <Button variant="ghost" disabled={cancelling} onClick={() => void cancelInstall()}>取消安装</Button>
          ) : null}
          {operation ? (
            <p role="status">
              {operation.state === "failed" ? "安装失败" : operation.state === "cancelled" ? "已取消安装" :
                operation.state === "succeeded" ? "安装完成" : INSTALL_PHASES[phase ?? "running"] ?? "安装中"}
            </p>
          ) : null}
          {operation?.error?.message && operation.state === "failed" ? <p role="alert">{operation.error.message}</p> : null}
          {installError ? <ErrorState error={installError} compact /> : null}
          {pollError ? <ErrorState error={pollError} onRetry={() => { setPollError(null); retryPoll((count) => count + 1); }} compact /> : null}
        </form>
      </details>
    </div>
  );
}
