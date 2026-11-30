import { useEffect, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { JavaProvisionPlan } from "../../api/java-provision";
import type { OperationRecord } from "../../api/types";
import { Button, ErrorState } from "../../components/primitives";

const PHASES: Record<string, string> = {
  discover: "正在查询 Adoptium 发行包",
  download: "正在下载并校验发行包",
  copy: "正在复制到暂存目录",
  preflight: "正在检查发行包",
  extract: "正在解压 Java",
  activate: "正在安装并绑定 Java",
  bind: "正在绑定已安装的 Java",
  done: "正在确认完成状态",
};

function inProgress(operation: OperationRecord | null) {
  return operation?.state === "queued" || operation?.state === "running";
}

export function JavaProvisionPanel({ api, instanceId, onApplied, disabled }: {
  api: ApiClient;
  instanceId: string;
  onApplied: () => void;
  disabled: boolean;
}) {
  const [plan, setPlan] = useState<JavaProvisionPlan | null>(null);
  const [operation, setOperation] = useState<OperationRecord | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [pollError, setPollError] = useState<unknown>(null);
  const [retry, setRetry] = useState(0);
  const operationId = operation?.id;
  const running = inProgress(operation);

  useEffect(() => {
    if (!operationId || !running) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const { operation: current } = await api.getOperation(operationId);
        if (disposed) return;
        if (current.kind !== "runtime.provision" || current.instanceId !== instanceId || current.id !== operationId) {
          throw new Error("Java 配置任务与当前实例不匹配");
        }
        setOperation(old => inProgress(old) ? current : old);
        if (!inProgress(current)) {
          setPlan(null);
          if (current.state === "succeeded") onApplied();
        } else {
          timer = setTimeout(poll, 750);
        }
      } catch (caught) {
        if (!disposed) setPollError(caught);
      }
    };
    timer = setTimeout(poll, 750);
    return () => { disposed = true; clearTimeout(timer); };
  }, [api, instanceId, onApplied, operationId, running, retry]);

  async function readPlan() {
    setRequesting(true);
    setError(null);
    try {
      const reviewed = await api.getJavaProvisionPlan(instanceId);
      if (reviewed.instanceId !== instanceId) throw new Error("Java 配置计划与当前实例不匹配");
      if (reviewed.activeOperationId) {
        const { operation: active } = await api.getOperation(reviewed.activeOperationId);
        if (active.kind !== "runtime.provision" || active.instanceId !== instanceId || active.id !== reviewed.activeOperationId) {
          throw new Error("Java 配置任务与当前实例不匹配");
        }
        setOperation(active);
        if (!inProgress(active)) {
          if (active.state === "succeeded") onApplied();
          setPlan(null);
          return;
        }
      } else {
        setOperation(null);
      }
      setPlan(reviewed);
    } catch (caught) {
      setError(caught);
    } finally {
      setRequesting(false);
    }
  }

  async function apply() {
    if (!plan?.available || !plan.canProvision) return;
    setRequesting(true);
    setError(null);
    setPollError(null);
    try {
      const { operation: started } = await api.provisionJava(instanceId, plan.revision);
      if (started.kind !== "runtime.provision" || started.instanceId !== instanceId) {
        throw new Error("Java 配置任务与当前实例不匹配");
      }
      setOperation(started);
    } catch (caught) {
      setPlan(null);
      setError(caught);
    } finally {
      setRequesting(false);
    }
  }

  async function cancel() {
    if (!operationId) return;
    setCancelling(true);
    setError(null);
    try {
      const { operation: updated } = await api.cancelRuntimeInstall(operationId);
      if (updated.kind !== "runtime.provision" || updated.instanceId !== instanceId || updated.id !== operationId) {
        throw new Error("Java 配置任务与当前实例不匹配");
      }
      setOperation(old => inProgress(old) ? updated : old);
      if (!inProgress(updated)) setPlan(null);
      setPollError(null);
    } catch (caught) {
      setError(caught);
    } finally {
      setCancelling(false);
    }
  }

  const phase = operation?.progress?.phase ?? "";
  const bytes = operation?.progress?.bytes ?? 0;
  const total = operation?.progress?.total ?? 0;
  return (
    <section aria-label="官方 Java">
      {!plan && !running ? (
        <Button variant="secondary" disabled={disabled || requesting} onClick={() => void readPlan()}>
          {requesting ? "正在检查 Java 需求" : "查找适用的官方 Java"}
        </Button>
      ) : null}
      {plan?.available ? (
        <p>Adoptium Temurin{plan.requiredMajor ? ` Java ${plan.requiredMajor}` : ""} · {plan.architecture} · Minecraft {plan.gameVersion}
          {plan.loader ? ` · ${plan.loader}${plan.loaderVersion ? ` ${plan.loaderVersion}` : ""}` : ""}
          {plan.requiredMajor === null ? " · Java 版本由 Minecraft 官方元数据确定" : ""}</p>
      ) : plan ? (
        <p role="status">{plan.reason === "unsupported_platform" ? "此系统架构无法自动配置 Java。" : "无法确定此游戏与加载器组合需要的 Java 版本。"}</p>
      ) : null}
      {plan?.available && !plan.canProvision ? <p>下载和绑定需要管理员权限。</p> : null}
      {plan?.available && plan.canProvision && !running ? (
        <Button variant="primary" disabled={disabled || requesting} onClick={() => void apply()}>下载并绑定 Java</Button>
      ) : null}
      {plan && !running ? <Button variant="ghost" disabled={requesting} onClick={() => setPlan(null)}>关闭预检</Button> : null}
      {operation ? (
        <p role="status">
          {running ? PHASES[phase] ?? "正在配置 Java" :
            operation.state === "succeeded" ? "Java 已绑定，将在下次启动时生效。" :
              operation.state === "cancelled" ? "已取消 Java 配置。" : "Java 配置失败。"}
          {running && phase === "download" && total > 0 ? ` ${Math.min(100, Math.floor(bytes * 100 / total))}%` : ""}
        </p>
      ) : null}
      {running && operation?.cancellable && plan?.canProvision ? (
        <Button variant="ghost" disabled={cancelling} onClick={() => void cancel()}>取消 Java 配置</Button>
      ) : null}
      {operation?.state === "failed" && operation.error?.message ? <p role="alert">{operation.error.message}</p> : null}
      {error ? <ErrorState error={error} compact /> : null}
      {pollError ? <ErrorState error={pollError} compact onRetry={() => { setPollError(null); setRetry(value => value + 1); }} /> : null}
    </section>
  );
}
