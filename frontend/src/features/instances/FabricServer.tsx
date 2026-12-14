import { useLayoutEffect, useMemo, useRef, useState } from "react";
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
    (plan.retainedTempBytes === undefined || (Number.isSafeInteger(plan.retainedTempBytes) && plan.retainedTempBytes >= 0 && plan.retainedTempBytes <= plan.size)) &&
    typeof plan.sha1 === "string" && /^[a-f0-9]{40}$/.test(plan.sha1) &&
    typeof plan.fingerprint === "string" && /^[a-f0-9]{64}$/.test(plan.fingerprint);
}

const phases: Record<string, string> = {
  checking: "核对官方文件", download: "正在下载", verifying: "正在校验", preparing: "正在写入实例", ready: "正在确认结果",
};

type Preparation = {
  plan?: FabricServerPlan;
  task?: OperationRecord;
  busy?: "check" | "submit";
  error?: unknown;
  uncertain?: boolean;
};

// One in-flight request and poll for the overview and the launch review. A
// change of server, connection or core invalidates even an unresolved request.
export function useFabricPreparation(api: ApiClient, instanceId: string | undefined, receipt: StartupReceipt | null,
  onTask: (task: OperationRecord) => void) {
  const scope = useMemo(() => ({}), [api, instanceId, receipt?.id, receipt?.fingerprint, receipt?.gameVersion]);
  const active = useRef<object | null>(null);
  const pending = useRef<object | null>(null);
  useLayoutEffect(() => {
    active.current = scope;
    return () => { active.current = null; };
  }, [scope]);
  const [value, setValue] = useState<Preparation & { scope: object }>();
  const { task, plan, busy, error, uncertain } = value?.scope === scope ? value : {};
  const running = task && downloading(task);
  const ready = plan?.ready || task?.state === "succeeded";
  const update = (fields: Preparation) => {
    if (active.current === scope) setValue({ scope, ...fields });
  };

  function accept(op: OperationRecord, expected?: string) {
    if (!op?.id || typeof op.id !== "string" || (expected && op.id !== expected) || op.instanceId !== instanceId ||
      op.kind !== "core.fabric.prepare" || !["running", "queued", "succeeded", "failed", "cancelled"].includes(op.state)) {
      throw new Error("未能核对预下载任务，请先在下载中心查看。");
    }
    update({ task: op });
    if (active.current === scope && (!expected || !downloading(op))) onTask(op);
  }
  const poll = useDownloadPoll(api, running ? task.id : undefined, op => accept(op, task?.id));

  async function request(confirmed?: FabricServerPlan) {
    if (!instanceId || !receipt || active.current !== scope || pending.current === scope ||
      busy || running || (confirmed && (confirmed.ready || confirmed !== plan))) return;
    pending.current = scope;
    update({ busy: confirmed ? "submit" : "check", uncertain });
    let submitted = false;
    try {
      if (confirmed) {
        const { operation } = await api.prepareFabricServer(instanceId, confirmed.fingerprint);
        submitted = true;
        if (active.current === scope) accept(operation);
      } else {
        const result = await api.planFabricServer(instanceId);
        if (!matches(result.plan, receipt)) throw new Error("检查结果与当前核心或版本不符，请刷新实例后重试。");
        update({ plan: result.plan });
      }
    } catch (caught) {
      const unknown = confirmed && uncertainResponse(caught);
      update({ error: unknown ? new Error("提交结果暂时未知，请先在下载中心或实例任务里核对进度。") : caught,
        uncertain: uncertain || submitted || unknown });
    } finally {
      if (pending.current === scope) pending.current = null;
    }
  }

  return receipt && instanceId ? { receipt, plan, task, busy, error, poll, request, ready, running,
    blocksLaunch: !!(busy || running || uncertain) } : null;
}
export type FabricPreparation = NonNullable<ReturnType<typeof useFabricPreparation>>;

export function FabricServer({ preparation, launch = false, disabled = false }: {
  preparation: FabricPreparation; launch?: boolean; disabled?: boolean;
}) {
  const { receipt, task, plan, busy, error, poll, request, ready, running } = preparation;
  const compact = launch && ready;
  const content = <>
    {!compact && !running && <p className="section-hint">{launch
      ? "网络慢时，可先用方屿下载原版服务端，支持暂停和续传。也可以直接启动，交给 Fabric 下载。"
      : `提前下载 Minecraft ${receipt.gameVersion} 原版服务端。此操作不会开服或代你同意 EULA。`}首次启动时 Fabric 仍可能下载依赖库。</p>}
    {plan && !compact && <div className="fabric-server__file">
      <strong>Mojang · {plan.gameVersion} · {downloadSize(plan.size)}</strong>
      <code>SHA-1 {plan.sha1}</code>
    </div>}
    {plan?.retainedTempBytes !== undefined && <p className="section-hint">Fabric 上次留下的临时文件
      （{plan.retainedTempBytes < 104858 ? plan.retainedTempBytes + " 字节" : downloadSize(plan.retainedTempBytes)}）将原样保留。
      {!ready && "方屿将单独准备原版服务端，不从这个临时文件续传。"}</p>}
    {ready && !launch && <p role="status">原版服务端已校验，按上方开服步骤继续即可。</p>}
    {running && task && <p role="status">{poll.message || (phases[task.progress?.phase ?? ""] ?? "等待准备") + transferText(task.progress)}</p>}
    {task?.state === "failed" && <p role="alert">{task.error?.message || "准备失败，请重新检查。"}</p>}
    {task?.state === "cancelled" && <p role="status">预下载已取消。</p>}
    {error ? <ErrorState error={error} compact /> : null}
    {poll.error ? <ErrorState error={poll.error} compact onRetry={poll.retry} /> : null}
    <div className="fabric-server__actions">
      {compact && <p role="status">Minecraft {receipt.gameVersion} 原版服务端已校验</p>}
      {plan && !plan.ready && <Button variant={launch ? "secondary" : "primary"} disabled={disabled} onClick={() => void request(plan)}>确认预下载 · {downloadSize(plan.size)}</Button>}
      {!running && <Button variant={plan ? "ghost" : "secondary"} disabled={disabled || !!busy} onClick={() => void request()}>
        {busy === "check" ? "正在核对 Mojang…" : busy === "submit" ? "正在提交…" : plan || task || error ? "重新检查" : "检查官方服务端"}
      </Button>}
      {(running || error || task?.state === "failed") ? <a href={routeToHash({ kind: "transfers" })}>打开下载中心</a> : null}
    </div>
  </>;
  if (launch) return <section className="fabric-launch" aria-label="Fabric 原版服务端">
    {!compact && <strong><IconDownload />首次启动加速 <span>{running ? "准备中" : "可选"}</span></strong>}
    {content}
  </section>;
  return <details className="instance-fold fabric-server">
    <summary id="fabric-preparation"><IconDownload />加速 Fabric 首次启动
      <span>{ready ? "原版包已就绪" : running ? "准备中" : "可选"}</span>
    </summary>
    {content}
  </details>;
}
