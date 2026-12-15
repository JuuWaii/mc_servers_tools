import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import { ApiError } from "../../api/errors";
import { choicesFor } from "./managedLoaderChoices";
import type { Capabilities, InstanceDetail, OperationRecord } from "../../api/types";
import { navigate } from "../../app/router";
import { Dialog } from "../../components/dialog";
import { Banner, Button, ErrorState } from "../../components/primitives";

const PHASES: Record<string, string> = { inspect: "检查源文件", copy: "正在复制", verify: "核对文件与实例状态" };

function stored(key: string) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

export function CloneInstance({ api, instance, core }: {
  api: ApiClient;
  instance: InstanceDetail;
  core?: Capabilities["core"];
}) {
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
  const type = instance.core.type;
  const loader = type === "forge" || type === "neoforge";
  const loaderLabel = type === "forge" ? "Forge" : "NeoForge";
  const profile = loader && core?.managedLoaderClone === true && type === instance.core.loader
    ? choicesFor(type, core.managedLoaders).find(choice =>
        choice.gameVersion === instance.mcVersion && choice.build === instance.core.loaderVersion)
    : undefined;
  const needsJava = profile && (!instance.javaBinding || instance.javaBinding.needsRebind);
  const supported = loader ? !!profile && !needsJava : ["vanilla", "paper", "purpur", "folia", "fabric"].includes(type);
  const canCopyWorld = !loader && supported;
  const copyWorld = canCopyWorld && world;
  const stopped = instance.state === "stopped";
  const portValid = !port || (/^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535 && Number(port) !== instance.port);
  const nameError = !name.trim() ? "请填写新实例名称。" : name.trim() === instance.name ? "请为副本取一个与源实例不同的名称。" : null;
  const valid = supported && stopped && portValid && !nameError;
  const blocked = needsJava
    ? `先给源实例绑定有效的 Java ${profile.javaMajor}，再创建副本。`
    : loader && core?.managedLoaderClone === true
      ? `请先使用方屿支持的 ${loaderLabel} 构建完成核心安装。仅下载了安装器或手动放入的核心无法克隆。`
      : "当前管理器支持普通单 JAR 核心。安装器实例请单独创建。";
  function showPreparation(focus: "core" | "java") {
    setOpen(false);
    navigate({ kind: "instance", id: instance.id, tab: "overview", focus: { kind: focus } });
  }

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
      const { operation } = await api.cloneInstance(instance.id, { name: name.trim(), port: port ? Number(port) : null, copyWorld, attemptId });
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
        {target && <Button variant="primary" onClick={() => { reset(); setOpen(false); navigate({ kind: "instance", id: target, tab: "overview", focus: { kind: "prepare" } }); }}>打开新实例</Button>}
        {(terminal || error instanceof ApiError && error.code === "OPERATION_NOT_FOUND") && <Button onClick={reset}>返回克隆设置</Button>}
        {attempt && !terminal && !!error && <Button disabled={busy} onClick={() => setRetry(n => n + 1)}>重新查询</Button>}
        {!terminal && op?.cancellable && <Button disabled={busy} onClick={() => void cancel()}>取消任务</Button>}
        {!attempt && !supported && core?.managedLoaderClone === true && loader && stopped &&
          <Button variant="primary" onClick={() => showPreparation(needsJava ? "java" : "core")}>{needsJava ? "配置 Java" : "查看核心安装"}</Button>}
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
        </> : !supported ? <Banner tone="warning">{blocked}</Banner> : <>
          {!stopped && <Banner tone="warning">请先正常停服。</Banner>}
          <div className="clone-fields">
            <label className="field"><span className="field__label">新实例名称</span>
              <input className="field__input" maxLength={80} data-initial-focus="true" value={name}
                aria-invalid={Boolean(nameError)} onChange={e => setName(e.target.value)} /></label>
            <label className="field"><span className="field__label">新游戏端口</span>
              <input className="field__input" inputMode="numeric" placeholder="留空自动选择" value={port} aria-invalid={!portValid} onChange={e => setPort(e.target.value)} /></label>
          </div>
          {nameError && <p role="alert">{nameError}</p>}
          {!portValid && <p role="alert">请留空，或选择与源实例不同的 1–65535 整数端口。</p>}
          {canCopyWorld && <label className="checkline"><input type="checkbox" checked={copyWorld} onChange={e => setWorld(e.target.checked)} />
            <span>复制已有世界和玩家进度</span></label>}
          <section className="clone-summary" aria-label="副本内容">
            <p className="clone-summary__title">{profile ? `${loaderLabel} ${profile.build} · Java ${profile.javaMajor}` : (copyWorld ? "沿用标准世界" : "生成新世界")}</p>
            {profile && <p>仅生成新世界。方屿会核对并复制已安装的核心和依赖，无需重新下载或运行安装器。</p>}
            <dl>
              <dt>世界</dt><dd>{copyWorld ? "标准 world、下界、末地和玩家进度。自定义维度或数据包不支持复制。" :
                "首次启动时创建，不沿用原地图、种子和玩家进度。"}</dd>
              <dt>沿用</dt><dd>{profile ? "Java 绑定、内存、常用游戏属性和方屿管理的模组。" : "版本、已验证核心、Java 绑定、内存、常用游戏属性和受管插件或模组。"}</dd>
              <dt>跳过</dt><dd>{profile ? "手动放入的模组、模组配置、账号名单、密钥、日志和备份。" : "插件配置、未受管文件、账号名单、密钥、日志和备份。"}</dd>
            </dl>
          </section>
          <p className="field-hint">副本默认开启正版验证。请核对组件和依赖，在新实例单独确认 EULA 和启动信任。</p>
        </>}
        {!!error && <ErrorState error={error} compact />}
      </div>
    </Dialog>
  </>;
}
