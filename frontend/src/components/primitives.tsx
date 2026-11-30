// 基础展示组件。数据真实性规则集中在这里：
//  - MetricValue：null/undefined 一律「暂无数据 + 原因」，绝不显示 0；
//  - StatusPill：状态文字必显，颜色只做辅助（色盲可用）；
//  - ErrorState：按错误 code 映射提示，展示 requestId 便于排查。
import type { ReactNode } from "react";
import { describeApiError } from "../api/errors";
import type { InstanceState } from "../api/types";
import { IconAlert, IconCheck, IconRefresh, IconX } from "./icons";

export type Tone = "info" | "success" | "warning" | "danger" | "neutral";

export function Button({
  children,
  onClick,
  variant = "secondary",
  disabled = false,
  disabledReason,
  type = "button",
  title,
  "data-cancel": cancel,
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  disabled?: boolean;
  disabledReason?: string;
  type?: "button" | "submit";
  title?: string;
  "data-cancel"?: "true";
}) {
  return (
    <button
      type={type}
      className={`btn btn--${variant}`}
      onClick={onClick}
      disabled={disabled}
      title={disabled ? (disabledReason ?? title) : title}
      aria-disabled={disabled || undefined}
      data-cancel={cancel}
    >
      {children}
    </button>
  );
}

export function Banner({
  tone = "info",
  children,
  role,
}: {
  tone?: Tone;
  children: ReactNode;
  role?: "status" | "alert";
}) {
  return (
    <div className={`banner banner--${tone}`} role={role ?? (tone === "danger" ? "alert" : "status")}>
      {children}
    </div>
  );
}

export function Spinner({ label = "加载中" }: { label?: string }) {
  return (
    <span className="spinner" role="status" aria-label={label}>
      <span className="spinner__dot" />
      <span className="spinner__text">{label}</span>
    </span>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <p className="empty__title">{title}</p>
      {description ? <p className="empty__description">{description}</p> : null}
      {action ? <div className="empty__action">{action}</div> : null}
    </div>
  );
}

export function ErrorState({
  error,
  onRetry,
  compact = false,
}: {
  error: unknown;
  onRetry?: () => void;
  compact?: boolean;
}) {
  const info = describeApiError(error);
  return (
    <div className={compact ? "error-state error-state--compact" : "error-state"} role="alert">
      <div className="error-state__head">
        <IconAlert size={18} />
        <p className="error-state__title">{info.title}</p>
      </div>
      <p className="error-state__detail">{info.detail}</p>
      {info.hint ? <p className="error-state__hint">{info.hint}</p> : null}
      {info.requestId ? (
        <p className="error-state__request">
          请求 ID：<code>{info.requestId}</code>
        </p>
      ) : null}
      {onRetry ? (
        <Button onClick={onRetry} variant="secondary">
          <IconRefresh size={14} /> 重试
        </Button>
      ) : null}
    </div>
  );
}

const STATE_LABEL: Record<InstanceState, string> = {
  stopped: "已停止",
  starting: "启动中",
  running: "运行中",
  stopping: "停止中",
  crashed: "已崩溃",
  installing: "安装中",
  restoring: "恢复中",
  unknown: "未知",
};

export function StatusPill({ state, reason }: { state: InstanceState; reason?: string | null }) {
  return (
    <span className={`pill pill--${state}`} title={reason ?? undefined}>
      <span className="pill__dot" aria-hidden="true" />
      <span>{STATE_LABEL[state] ?? "未知"}</span>
    </span>
  );
}

const REASON_LABEL: Record<string, string> = {
  "not-running": "实例已停止",
  "owned-status-listener-unavailable": "尚未找到本实例的回环监听",
  "minecraft-status-unavailable": "本实例未返回玩家数",
  "no-source": "服务端未提供",
  "process-sample-unavailable": "进程存在但本次采样不可用",
  stale: "数据已过期",
  unavailable: "不可用",
};

export interface MetricInput {
  value: number | null | undefined;
  unit?: string;
  reason?: string | null;
  source?: string | null;
  sampledAtMs?: number | null;
  digits?: number;
}

export function formatMetric(metric: MetricInput): string {
  if (metric.value === null || metric.value === undefined) return "暂无数据";
  const digits = metric.digits ?? (metric.unit === "%" ? 1 : 0);
  const num = Number(metric.value);
  if (!Number.isFinite(num)) return "暂无数据";
  const value = digits > 0 ? num.toFixed(digits) : String(Math.round(num));
  return metric.unit ? `${value} ${metric.unit}` : value;
}

export function MetricValue({ label, metric }: { label: string; metric: MetricInput }) {
  const hasValue = metric.value !== null && metric.value !== undefined;
  const reason = metric.reason ? (REASON_LABEL[metric.reason] ?? metric.reason) : null;
  const title = hasValue
    ? [metric.source ? `来源：${metric.source}` : null, metric.sampledAtMs ? `采样：${new Date(metric.sampledAtMs).toLocaleString()}` : null]
        .filter(Boolean)
        .join(" · ")
    : `该指标当前没有真实来源${reason ? `（${reason}）` : ""}；本软件不估算、不以 0 冒充。`;
  return (
    <div className={`metric ${hasValue ? "" : "metric--empty"}`}>
      <span className="metric__label">{label}</span>
      <span className="metric__value" title={title}>
        {hasValue ? formatMetric(metric) : "暂无数据"}
      </span>
      {!hasValue && reason ? <span className="metric__reason">{reason}</span> : null}
    </div>
  );
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function formatRelative(ms: number | null | undefined): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(ms).toLocaleString();
}

export function TrustBoundaryNote({
  trustBoundary,
  note,
}: {
  trustBoundary: string;
  note?: string | null;
}) {
  return (
    <div className="trust-note" role="note">
      <span className="trust-note__icon" aria-hidden="true">
        <IconCheck size={14} />
      </span>
      <div>
        <p className="trust-note__title">隔离与信任边界</p>
        <p className="trust-note__body">
          {note ??
            "本软件为每个实例提供独立的进程、数据与端口；这不是恶意 mod 的 OS 级沙箱——第三方 JAR 与应用同用户权限运行，可能访问其它文件。"}
        </p>
        <p className="trust-note__meta">trustBoundary: {trustBoundary}</p>
      </div>
    </div>
  );
}

export function CapabilityNotice({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="capability-notice" role="note">
      <span className="capability-notice__badge">当前版本未实现</span>
      <div>
        <p className="capability-notice__title">{title}</p>
        <p className="capability-notice__detail">{detail}</p>
      </div>
    </div>
  );
}

export function Toast({ message, tone, onClose }: { message: string; tone: Tone; onClose: () => void }) {
  return (
    <div className={`toast toast--${tone}`} role={tone === "danger" ? "alert" : "status"}>
      <span>{message}</span>
      <button type="button" className="toast__close" onClick={onClose} aria-label="关闭提示">
        <IconX size={12} />
      </button>
    </div>
  );
}
