// /instances/{id}/metrics：停服 process=null、players/tps/mspt 无来源 null+reason → “暂无数据”，不显示 0。
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, InstanceMetrics } from "../../api/types";
import { useAsync } from "../../app/hooks";
import { Button, ErrorState, MetricValue, Spinner, formatBytes, formatRelative } from "../../components/primitives";
import { IconRefresh } from "../../components/icons";

export function MetricsPanel({ api, instance }: { api: ApiClient; instance: InstanceDetail }) {
  const [state, reload] = useAsync<{ metrics: InstanceMetrics }>(() => api.getInstanceMetrics(instance.id), [instance.id, instance.state]);
  const m = state.data?.metrics;
  // Distinguish "no process/source" from "process exists but this ps sample failed".
  const processCpuReason = m?.process ? (m.process.cpuPercent == null ? "process-sample-unavailable" : null) : "no-source";
  const processRssReason = m?.process ? (m.process.rssBytes == null ? "process-sample-unavailable" : null) : "no-source";
  return (
    <div className="metrics-panel">
      <div className="components__toolbar">
        <span className="section-hint">指标来自后端采样（`/metrics`）；无来源显示“暂无数据”，不以 0 冒充。</span>
        <Button variant="ghost" onClick={reload} title="重新采样"><IconRefresh size={14} /> 刷新</Button>
      </div>
      {state.status === "loading" ? <Spinner label="读取指标" /> : null}
      {state.status === "error" ? <ErrorState error={state.error} onRetry={reload} compact /> : null}
      {m ? (
        <>
          <div className="metrics-grid">
            <MetricValue label="CPU" metric={{ value: m.process?.cpuPercent ?? null, unit: "%", reason: processCpuReason, source: "process" }} />
            <MetricValue label="进程 RSS" metric={{ value: m.process?.rssBytes == null ? null : Math.round(m.process.rssBytes / (1024 * 1024)), unit: "MiB", reason: processRssReason, source: "process" }} />
            <MetricValue label="磁盘剩余" metric={{ value: m.disk ? Math.round(m.disk.freeBytes / (1024 * 1024)) : null, unit: "MiB", reason: m.disk ? null : "no-source", source: "disk" }} />
            <MetricValue label="玩家" metric={{ value: m.players?.online ?? null, unit: m.players?.max == null ? "" : `/ ${m.players.max}`, reason: m.players?.reason ?? (m.players?.online == null ? "no-source" : null), source: "Minecraft Status" }} />
            <MetricValue label="TPS" metric={{ value: m.tps, unit: "", digits: 1, reason: m.tpsReason ?? (m.tps == null ? "no-source" : null), source: "server" }} />
            <MetricValue label="MSPT" metric={{ value: m.mspt, unit: "ms", digits: 1, reason: m.msptReason ?? (m.mspt == null ? "no-source" : null), source: "server" }} />
          </div>
          <p className="field-hint">
            采样 {formatRelative(m.sampledAtMs)} · 进程 {m.process?.pid ? `PID ${m.process.pid} · uptime ${Math.round((m.process.uptimeMs ?? 0) / 1000)}s` : "停服（process=null）"} · 磁盘已用 {m.disk ? formatBytes(m.disk.usedBytes) : "暂无数据"}
          </p>
        </>
      ) : null}
    </div>
  );
}
