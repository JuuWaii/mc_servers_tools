import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import type { InstanceDetail, OperationRecord } from "../../api/types";
import { navigate } from "../../app/router";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState } from "../../components/primitives";

const PHASES: Record<string, string> = { inspect: "检查源文件", copy: "正在复制", verify: "核对文件与实例状态" };

function stored(key: string) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

export function CloneInstance({ api, instance }: { api: ApiClient; instance: InstanceDetail }) {
  const key = "mc001.clone." + instance.id;
  const [attempt, setAttempt] = useState(() => stored(key));
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(instance.name.slice(0, 75) + " 副本");
  const [port, setPort] = useState("");
  const [world, setWorld] = useState(false);
  const [op, setOp] = useState<OperationRecord>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [retry, setRetry] = useState(0);
  const target = op?.state === "succeeded" && op.result?.instanceId;
  const terminal = !!op && ["failed", "cancelled", "succeeded"].includes(op.state);
  const supported = ["vanilla", "paper", "purpur", "folia", "fabric"].includes(instance.core.type);
  const stopped = instance.state === "stopped";
  const portValid = !port || (/^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535 && Number(port) !== instance.port);
  const valid = supported && stopped && portValid && name.trim() && name.trim() !== instance.name;

  function remember(id: string | null) {
    setAttempt(id);
    try {
      if (id) sessionStorage.setItem(key, id);
      else sessionStorage.removeItem(key);
    } catch { /* In-memory tracking still works without browser storage. */ }
  }

  useEffect(() => {
    if (!attempt || !open || busy || terminal) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function check(id: string) {
      try {
        const { operation } = await api.lookupClone(instance.id, id);
        if (disposed) return;
        if (operation.kind !== "instance.clone" || operation.instanceId !== instance.id) throw new Error("任务归属不符");
        setError(null);
        setOp(operation);
        if (["queued", "running"].includes(operation.state)) timer = setTimeout(() => void check(id), 800);
      } catch (caught) {
        if (disposed) return;
        setError(caught);
      }
    }
    void check(attempt);
    return () => { disposed = true; clearTimeout(timer); };
  }, [api, instance.id, open, attempt, retry, busy, terminal]);

  async function submit() {
    if (busy || !valid || attempt) return;
    const attemptId = crypto.randomUUID();
    setBusy(true);
    setError(null);
    remember(attemptId);
    try {
      const { operation } = await api.cloneInstance(instance.id, { name: name.trim(), port: port ? Number(port) : null, copyWorld: world, attemptId });
      if (operation.kind !== "instance.clone" || operation.instanceId !== instance.id) throw new Error("任务归属不符");
      setOp(operation);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status >= 400 && caught.status < 500) remember(null);
      setError(caught);
    } finally { setBusy(false); }
  }

  async function cancel() {
    if (busy || !op?.cancellable) return;
    setBusy(true);
    try { await api.cancelOperation(op.id); }
    catch (caught) { setError(caught); }
    finally { setBusy(false); }
  }

  function reset() {
    remember(null);
    setOp(undefined);
    setError(null);
    setWorld(false);
    setPort("");
  }

  if (!stopped && !attempt && !open) return null;
  return <>
    <Button variant="secondary" onClick={() => setOpen(true)}>{attempt ? "查看克隆" : "克隆实例"}</Button>
    <Dialog open={open} title="克隆实例" description={`源实例 · ${instance.name} · Minecraft ${instance.mcVersion}`}
      onClose={() => setOpen(false)} footer={<>
        <Button variant="secondary" onClick={() => setOpen(false)}>{attempt ? "关闭" : "取消"}</Button>
        {target && <Button variant="primary" onClick={() => { reset(); setOpen(false); navigate({ kind: "instance", id: target, tab: "overview" }); }}>打开新实例</Button>}
        {(terminal || error instanceof ApiError && error.code === "OPERATION_NOT_FOUND") && <Button onClick={reset}>返回克隆设置</Button>}
        {attempt && !terminal && !!error && <Button disabled={busy} onClick={() => setRetry(n => n + 1)}>重新查询</Button>}
        {!terminal && op?.cancellable && <Button disabled={busy} onClick={() => void cancel()}>取消任务</Button>}
        {!attempt && supported && <Button variant="primary" disabled={busy || !valid} onClick={() => void submit()}>开始克隆</Button>}
      </>}>
      <div className="form">
        {attempt ? <>
          <p role="status">{target ? "克隆完成。请在新实例单独确认 EULA 和启动信任。" :
            op?.state === "cancelled" ? "克隆已取消" : op?.state === "failed" ? op.error?.message ?? "克隆失败" :
            error ? "尚未确认提交结果，请先查询同一任务。" :
            PHASES[op?.progress?.phase ?? ""] ?? "正在查询克隆任务…"}
          </p>
          {!terminal && !!op?.progress?.total && <progress max={op.progress.total} value={op.progress.done} aria-label="复制进度" />}
          {!terminal && <p>关闭窗口后可回到此实例查看克隆结果。</p>}
        </> : !supported ? <Banner tone="warning">当前支持 Vanilla、Paper、Purpur、Folia 和 Fabric 普通单 JAR 实例。安装器实例请单独创建。</Banner> : <>
          {!stopped && <Banner tone="warning">请先正常停服。</Banner>}
          <label className="field"><span className="field__label">新实例名称</span>
            <input className="field__input" maxLength={80} autoFocus value={name} onChange={e => setName(e.target.value)} /></label>
          <label className="field"><span className="field__label">新游戏端口</span>
            <input className="field__input" inputMode="numeric" placeholder="留空自动选择" value={port} aria-invalid={!portValid} onChange={e => setPort(e.target.value)} /></label>
          {!portValid && <p role="alert">请留空，或选择与源实例不同的 1–65535 整数端口。</p>}
          <label className="checkline"><input type="checkbox" checked={world} onChange={e => setWorld(e.target.checked)} />
            <span>复制已有世界和玩家进度</span></label>
          <p>{world ? "仅复制标准 world 地图、常用世界数据及玩家进度，含标准下界和末地。不支持自定义维度或数据包。" : "默认首次开服生成新世界，不沿用种子。"}</p>
          <p>沿用版本、已验证核心、Java 绑定、内存、常用游戏属性和受管插件或模组 JAR。请确认这些组件可以在副本中运行。</p>
          <p>跳过插件配置、未受管文件、授权名单、密钥、日志、备份及运行状态。重置为正版验证，EULA 需单独确认。</p>
        </>}
        {!!error && <ErrorState error={error} compact />}
      </div>
    </Dialog>
  </>;
}
