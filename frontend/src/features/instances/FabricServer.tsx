import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { FabricServerPlan, InstanceDetail, Meta, OperationRecord, StartupEligibility, StartupReceipt } from "../../api/types";
import { routeToHash } from "../../app/router";
import { IconDownload } from "../../components/icons";
import { Button, ErrorState } from "../../components/primitives";
import { downloading, downloadSize, transferText, uncertainResponse, useDownloadPoll } from "../library/downloadTracking";

export function fabricReceipt(instance: InstanceDetail, meta: Meta | null, check: StartupEligibility | null) {
  const receipt = check?.receipt;
  if (meta?.capabilities.fabricServerPrepare !== true || meta.canPrepareCore !== true || meta.canOperateInstances === false ||
    instance.state !== "stopped" || instance.core?.type !== "fabric" || check?.instanceId !== instance.id ||
    !receipt?.id || receipt.provider !== "fabric" || receipt.gameVersion !== instance.mcVersion) return null;
  return receipt;
}

function matches(plan: FabricServerPlan, receipt: StartupReceipt) {
  return plan?.receiptId === receipt.id && plan.gameVersion === receipt.gameVersion &&
    typeof plan.ready === "boolean" && Number.isSafeInteger(plan.size) && plan.size > 0 &&
    typeof plan.sha1 === "string" && /^[a-f0-9]{40}$/.test(plan.sha1) &&
    typeof plan.fingerprint === "string" && /^[a-f0-9]{64}$/.test(plan.fingerprint);
}

const phases: Record<string, string> = {
  checking: "核对官方文件", download: "正在下载", verifying: "正在校验", preparing: "正在写入实例", ready: "正在确认结果",
};

export function FabricServer({ api, instanceId, receipt, onTask }: {
  api: ApiClient; instanceId: string; receipt: StartupReceipt; onTask: (task: OperationRecord) => void;
}) {
  const [plan, setPlan] = useState<FabricServerPlan>();
  const [task, setTask] = useState<OperationRecord>();
  const [busy, setBusy] = useState<"check" | "submit">();
  const [error, setError] = useState<unknown>();
  const active = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const running = task && downloading(task);
  const ready = plan?.ready || task?.state === "succeeded";

  function accept(op: OperationRecord, expected?: string) {
    if (!op?.id || (expected && op.id !== expected) || op.instanceId !== instanceId || op.kind !== "core.fabric.prepare") {
      throw new Error("未能核对预下载任务，请先在下载中心查看。");
    }
    setTask(op);
    if (!expected || !downloading(op)) onTask(op);
  }
  const poll = useDownloadPoll(api, running ? task.id : undefined, op => accept(op, task?.id));

  async function request(confirmed?: FabricServerPlan) {
    if (busy || running || (confirmed && (confirmed.ready || confirmed !== plan))) return;
    setBusy(confirmed ? "submit" : "check");
    setPlan(undefined);
    setTask(undefined);
    setError(undefined);
    try {
      if (confirmed) {
        const { operation } = await api.prepareFabricServer(instanceId, confirmed.fingerprint);
        if (active.current) accept(operation);
      } else {
        const result = await api.planFabricServer(instanceId);
        if (!matches(result.plan, receipt)) throw new Error("检查结果与当前核心或版本不符，请刷新实例后重试。");
        if (active.current) setPlan(result.plan);
      }
    } catch (caught) {
      if (active.current) setError(confirmed && uncertainResponse(caught)
        ? new Error("提交结果暂时未知，请先在下载中心或实例任务里核对进度。") : caught);
    } finally {
      if (active.current) setBusy(undefined);
    }
  }

  return <details className="instance-fold fabric-server">
    <summary><IconDownload />加速 Fabric 首次启动
      <span>{ready ? "原版包已就绪" : running ? "准备中" : "可选"}</span>
    </summary>
    <p className="section-hint">提前下载 Minecraft {receipt.gameVersion} 原版服务端。首次启动时 Fabric 仍可能下载依赖库。此操作不会开服或代你同意 EULA。</p>
    {plan && <div className="fabric-server__file">
      <strong>Mojang · {plan.gameVersion} · {downloadSize(plan.size)}</strong>
      <code>SHA-1 {plan.sha1}</code>
    </div>}
    {ready && <p role="status">原版服务端已校验，按上方开服步骤继续即可。</p>}
    {running && <p role="status">{poll.message || (phases[task.progress?.phase ?? ""] ?? "等待准备") + transferText(task.progress)}</p>}
    {task?.state === "failed" && <p role="alert">{task.error?.message || "准备失败，请重新检查。"}</p>}
    {task?.state === "cancelled" && <p role="status">预下载已取消。</p>}
    {error ? <ErrorState error={error} compact /> : null}
    {poll.error ? <ErrorState error={poll.error} compact onRetry={poll.retry} /> : null}
    <div className="fabric-server__actions">
      {plan && !plan.ready && <Button variant="primary" onClick={() => void request(plan)}>确认预下载 · {downloadSize(plan.size)}</Button>}
      {!running && <Button variant={plan ? "ghost" : "secondary"} disabled={!!busy} onClick={() => void request()}>
        {busy === "check" ? "正在核对 Mojang…" : busy === "submit" ? "正在提交…" : plan || task || error ? "重新检查" : "检查官方服务端"}
      </Button>}
      {(running || error || task?.state === "failed") ? <a href={routeToHash({ kind: "transfers" })}>打开下载中心</a> : null}
    </div>
  </details>;
}
