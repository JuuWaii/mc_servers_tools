// /instances/{id}/metrics：停服 process=null、players/tps/mspt 无来源 null+reason → “暂无数据”，不显示 0。
import { useEffect } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, InstanceMetrics } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Button, ErrorState, MetricValue, Spinner, formatBytes, formatRelative } from "../../components/primitives";
import { IconRefresh } from "../../components/icons";

export function MetricsPanel({ api, instance, available = true, onStateMismatch }: { api: ApiClient; instance: InstanceDetail; available?: boolean; onStateMismatch?: () => void }) {
  const [state, reload] = useAsync<{ metrics: InstanceMetrics } | null>(() =>
    available ? api.getInstanceMetrics(instance.id) : Promise.resolve(null), [instance.id, instance.state, available]);
  useEffect(() => {
    if (!available || instance.state !== "running" || state.status !== "success") return;
    const timer = setInterval(() => { if (!document.hidden) reload(); }, 10000);
    return () => clearInterval(timer);
  }, [instance.state, available, state.status, reload]);
  const mismatch = instance.state === "running" && state.status === "success"
    && state.data?.metrics.instanceId === instance.id && state.data.metrics.players?.reason === "not-running";
  useEffect(() => {
    if (mismatch) onStateMismatch?.();
  }, [mismatch, onStateMismatch]);
  if (!available) {
    const { metrics: m } = instance;
    return <div className="metrics-grid">
      <MetricValue label="CPU" metric={{ value: m.cpuPercent ?? null, unit: "%", reason: m.cpuPercent == null ? "no-source" : null }} />
      <MetricValue label="内存" metric={{ value: m.rssBytes == null ? null : Math.round(m.rssBytes / 1048576), unit: "MiB", reason: m.rssBytes == null ? "no-source" : null }} />
      <MetricValue label="磁盘" metric={{ value: m.diskBytes == null ? null : Math.round(m.diskBytes / 1048576), unit: "MiB", reason: m.diskBytes == null ? "no-source" : null }} />
      <MetricValue label="玩家" metric={{ value: instance.players?.online ?? null, unit: instance.players ? "/ " + instance.players.max : "", reason: instance.players ? null : "no-source" }} />
      <MetricValue label="TPS" metric={{ value: m.tps, unit: "", reason: m.tpsReason }} />
      <MetricValue label="MSPT" metric={{ value: m.mspt, unit: "ms", reason: m.msptReason }} />
    </div>;
  }
  const m = state.data?.metrics.instanceId === instance.id && state.status !== "error" ? state.data.metrics : null;
  // Distinguish "no process/source" from "process exists but this ps sample failed".
  const processCpuReason = m?.process ? (m.process.cpuPercent == null ? "process-sample-unavailable" : null) : "no-source";
  const processRssReason = m?.process ? (m.process.rssBytes == null ? "process-sample-unavailable" : null) : "no-source";
  return (
    <div className="metrics-panel">
      <div className="components__toolbar">
        <span className="section-hint">{instance.state === "running" ? "运行实况 · 每 10 秒刷新" : "最近采样"}</span>
        <Button variant="ghost" onClick={reload} title="重新采样"><IconRefresh size={14} /> 刷新</Button>
      </div>
      {state.status === "loading" && !m ? <Spinner label="读取指标" /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} compact /> : null}
      {mismatch ? <p className="section-hint" role="status">采样时未找到运行进程，请核对实例状态。</p> : m ? (
        <>
          <div className="metrics-grid">
            <MetricValue label="CPU" metric={{ value: m.process?.cpuPercent ?? null, unit: "%", reason: processCpuReason, source: "process" }} />
            <MetricValue label="进程内存" metric={{ value: m.process?.rssBytes == null ? null : Math.round(m.process.rssBytes / (1024 * 1024)), unit: "MiB", reason: processRssReason, source: "process" }} />
            <MetricValue label="磁盘剩余" metric={{ value: m.disk ? Math.round(m.disk.freeBytes / (1024 * 1024)) : null, unit: "MiB", reason: m.disk ? null : "no-source", source: "disk" }} />
            <MetricValue label="玩家" metric={{ value: m.players?.online ?? null, unit: m.players?.max == null ? "" : `/ ${m.players.max}`, reason: m.players?.reason ?? (m.players?.online == null ? "no-source" : null), source: "Minecraft Status" }} />
            <MetricValue label="TPS" metric={{ value: m.tps, unit: "", digits: 1, reason: m.tpsReason ?? (m.tps == null ? "no-source" : null), source: "server" }} />
            <MetricValue label="MSPT" metric={{ value: m.mspt, unit: "ms", digits: 1, reason: m.msptReason ?? (m.mspt == null ? "no-source" : null), source: "server" }} />
          </div>
          <p className="field-hint">
            采样 {formatRelative(m.sampledAtMs)} {m.process?.uptimeMs != null ? ` · 已运行 ${Math.round(m.process.uptimeMs / 1000)} 秒` : ""} · 磁盘已用 {m.disk ? formatBytes(m.disk.usedBytes) : "暂无数据"}
          </p>
        </>
      ) : null}
    </div>
  );
}
