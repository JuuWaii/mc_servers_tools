import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import { installerFailure, installerStage, libraryCountLabel } from "../core/installerFeedback";
import type { InstanceTask, InstanceTaskState } from "../../api/instance-tasks";
import { useVisibleRead } from "../../app/useVisibleRead";
import { Button, EmptyState, ErrorState, Spinner, formatBytes } from "../../components/primitives";
import { IconChevronRight, IconRefresh } from "../../components/icons";

export const STATES: Record<InstanceTaskState, string> = {
  queued: "排队中",
  running: "进行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const TASKS: Record<string, { name: string; success: string }> = {
  "instance.clone": { name: "克隆实例", success: "副本已创建" },
  "runtime.provision": { name: "配置 Java", success: "此实例的 Java 绑定已保存" },
  "sources.core": { name: "安装核心", success: "服务端核心已安装" },
  "core.fabric.prepare": { name: "预下载 Fabric 所需的原版包", success: "原版服务端已校验并就位" },
  "core.install": { name: "安装核心", success: "服务端核心已安装" },
  "core.installer.download": { name: "下载核心安装器", success: "核心安装器已下载" },
  "core.installer.install": { name: "运行核心安装器", success: "服务端核心已安装" },
  "components.install": { name: "安装组件", success: "组件已安装" },
  "components.upgrade": { name: "升级组件", success: "组件已升级" },
  "components.remove": { name: "移除组件", success: "组件已移除" },
  "storage.snapshot.create": { name: "创建备份", success: "备份已创建" },
  "storage.restore": { name: "恢复备份", success: "已从备份恢复" },
  "migration.publish": { name: "发布迁移", success: "迁移结果已发布" },
  "migration.rollback-published": { name: "回退迁移", success: "已回退本次迁移" },
};

const PHASES: Record<string, string> = {
  discover: "查找发行包", download: "下载", downloading: "下载", "pack-download": "下载整合包",
  "pack-inspect": "检查整合包", inspect: "检查源文件", preflight: "检查运行条件",
  quiesce: "等待世界保存", copy: "复制文件", hash: "计算文件校验值", verify: "校验文件",
  extract: "解压", resolve: "查找资源", activate: "准备启用", bind: "保存 Java 绑定",
  install: "安装", installing: "安装", upgrading: "升级组件",
  "verify-rollback": "核对回退条件", "stage-candidate": "准备迁移文件", trial: "试运行",
  done: "正在收尾", installed: "正在收尾", published: "正在收尾", "rolled-back": "正在收尾",
};

const ERROR_LABELS: Record<string, string> = {
  STORAGE_RESTORE_RECOVERY_REQUIRED: "世界恢复未确认，请保留原件与暂存目录",
  STORAGE_RESTORE_INTERRUPTED: "恢复已中断，请核对原世界",
  CLONE_SOURCE_INVALID: "源实例或文件不符合克隆条件",
  CLONE_INTERRUPTED: "克隆被中断，请重新克隆",
  CLONE_FAILED: "克隆失败，请检查源文件和磁盘",
  CLONE_CLEANUP_REQUIRED: "请检查磁盘并重启管理器以清理暂存",
  CHECKSUM_MISMATCH: "文件校验未通过",
  SHA256_MISMATCH: "文件校验未通过",
  NETWORK_ERROR: "网络请求失败",
  STORAGE_INSUFFICIENT_SPACE: "存储空间不足",
  STORAGE_QUIESCE_UNSUPPORTED: "当前无法在线一致性备份",
  STORAGE_SNAPSHOT_PROTECTED: "备份受保护",
  INSTALLER_INTERRUPTED: "安装器运行已中断",
  JAVA_DOWNLOAD_TIMEOUT: "Java 下载超时，请检查网络后重试",
  JAVA_DOWNLOAD_NETWORK: "Java 下载中断，请检查网络后重试",
  JAVA_ADOPTIUM_CHECKSUM_MISMATCH: "发行包校验失败，请重新下载",
  JAVA_DISK_FULL: "请释放磁盘空间后重试",
  DISK_SPACE_INSUFFICIENT: "磁盘空间不足",
  JAVA_PROVISION_TARGET_CHANGED: "版本或绑定已变化，请重新选择 Java",
  JAVA_PROVISION_INTERRUPTED: "Java 配置已中断",
};

const taskTimeFormat = new Intl.DateTimeFormat(undefined, {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

function isPending(task: InstanceTask | null) {
  return task?.state === "queued" || task?.state === "running";
}

function librarySummary(task: InstanceTask) {
  return task.kind === "core.installer.install" && task.state === "running" && task.phase === "downloading"
    ? libraryCountLabel(task.libraries) : null;
}

function taskPhase(task: InstanceTask) {
  if (task.kind === "core.installer.install" && task.phase === "downloading") {
    return librarySummary(task) ? "正在准备启动依赖" : "正在准备服务端文件";
  }
  const stage = installerStage(task.kind, task.phase);
  if (stage) return stage;
  return task.phase && Object.hasOwn(PHASES, task.phase) ? PHASES[task.phase] : "正在处理";
}

function taskProgress(task: InstanceTask) {
  if (task.state !== "running") return null;
  const { progress, transfer, phase, kind } = task;
  const libraries = librarySummary(task);
  if (transfer && (phase === "download" || phase === "downloading" || phase === "pack-download")) {
    const bytes = transfer.totalBytes === null
      ? formatBytes(transfer.bytes)
      : [formatBytes(transfer.bytes), formatBytes(transfer.totalBytes)].join(" / ");
    return libraries ? libraries + " · " + bytes : bytes;
  }
  if (libraries) return libraries;
  // Operation progress is merged by the API. Only label file counts for
  // phases that write their own counts, since later phases may inherit them.
  const countedFiles = (phase === "hash" && kind === "storage.snapshot.create") ||
    (phase === "copy" && ["instance.clone", "storage.snapshot.create", "storage.restore"].includes(kind));
  return countedFiles && progress ? `${progress.done} / ${progress.total} 个文件` : null;
}

function taskDefinition(task: InstanceTask) {
  return Object.hasOwn(TASKS, task.kind) ? TASKS[task.kind] : undefined;
}

function taskElapsed(task: InstanceTask) {
  const { createdAtMs, updatedAtMs } = task;
  if (isPending(task) || !Number.isSafeInteger(createdAtMs) || !Number.isSafeInteger(updatedAtMs) ||
    createdAtMs <= 0 || updatedAtMs < createdAtMs) return null;
  const seconds = Math.floor((updatedAtMs - createdAtMs) / 1000);
  if (seconds < 1) return "不足 1 秒";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (hours) return minutes ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  if (minutes) return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
  return `${rest} 秒`;
}

function taskMessage(task: InstanceTask) {
  switch (task.state) {
    case "queued": return "等待执行";
    case "running": return [taskPhase(task), taskProgress(task)].filter(Boolean).join(" · ");
    case "succeeded": return taskDefinition(task)?.success ?? "操作已完成";
    case "cancelled": return "操作已取消";
    case "failed": return installerFailure(task.kind, task.errorCode) ?? ((task.errorCode && ERROR_LABELS[task.errorCode]) || "任务执行失败");
  }
}

export function TaskSummary({ task }: { task: InstanceTask }) {
  const elapsed = taskElapsed(task);
  return <>
    {task.state === "failed" ? <span className="instance-task-row__failure">
      {taskMessage(task)}{task.errorCode ? <> · <code>{task.errorCode}</code></> : null}
    </span> : taskMessage(task)}
    {elapsed ? <span className="instance-task-row__elapsed"> · 用时 {elapsed}</span> : null}
  </>;
}

export function taskName(task: InstanceTask) {
  return taskDefinition(task)?.name ?? "其他任务";
}

type TaskDestination = "java" | "core" | "components" | "archive" | "migration";

function taskDestination(task: InstanceTask): TaskDestination | null {
  if (task.kind === "runtime.provision") return "java";
  if (task.kind.startsWith("components.")) return "components";
  if (task.kind.startsWith("storage.")) return "archive";
  if (task.kind.startsWith("core.") || task.kind === "sources.core") return "core";
  if (task.kind.startsWith("migration.")) return "migration";
  return null;
}

const destinationLabels: Record<TaskDestination, { visit: string; repair: string }> = {
  java: { visit: "查看 Java 绑定", repair: "重新检查 Java" },
  core: { visit: "查看核心", repair: "检查核心" },
  components: { visit: "查看组件", repair: "检查组件" },
  archive: { visit: "查看存档", repair: "查看存档" },
  migration: { visit: "查看迁移", repair: "检查迁移" },
};

export function InstanceTasksPanel({ api, instanceId, instanceName, taskId, onOpenTask, onOpenLogs, repairs }: {
  repairs?: Partial<Record<TaskDestination, () => void>>;
  api: ApiClient;
  instanceId: string;
  instanceName: string;
  taskId?: string;
  onOpenTask: (id?: string) => void;
  onOpenLogs?: () => void;
}) {
  const [filter, setFilter] = useState<InstanceTaskState | "">("");
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const [page, reloadPage] = useVisibleRead(
    signal => api.listInstanceTasks(instanceId, { limit: 20, state: filter || undefined, cursor }, signal),
    [api, instanceId, filter, cursor], {
      interval: state => state.status === "success" && (!cursor ||
        state.data?.items.some(task => task.instanceId === instanceId && isPending(task))) ? 5000 : undefined,
    });
  const [detail, reloadDetail] = useVisibleRead(async signal => {
    if (!taskId) return null;
    const { operation } = await api.getInstanceTask(instanceId, taskId, signal);
    if (operation.id !== taskId || operation.instanceId !== instanceId) throw new Error("找不到当前实例的这项任务");
    return operation;
  }, [api, instanceId, taskId], { enabled: !!taskId, interval: state => isPending(state.data) ? 3000 : undefined });
  const heading = useRef<HTMLHeadingElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const focusedTask = useRef<string | undefined>(undefined);
  const items = page.data?.items.filter(task => task.instanceId === instanceId) ?? [];
  const selected = detail.data?.id === taskId && detail.data?.instanceId === instanceId ? detail.data : null;
  const destination = selected?.state === "succeeded" || selected?.state === "failed"
    ? taskDestination(selected) : null;
  const elapsed = selected && taskElapsed(selected);
  const progress = selected && taskProgress(selected);

  useEffect(() => {
    if (!taskId) {
      if (focusedTask.current) listHeading.current?.focus();
      focusedTask.current = undefined;
      return;
    }
    if (detail.status === "loading" || focusedTask.current === taskId) return;
    focusedTask.current = taskId;
    heading.current?.focus();
  }, [taskId, detail.status]);

  const pendingPage = page.status === "loading";
  return (
    <>
      {taskId ? (
        <section className="binding-card" id="instance-task-detail" aria-labelledby="instance-task-detail-title">
          <h2 id="instance-task-detail-title" className="section-title" tabIndex={-1} ref={heading}>任务详情</h2>
          {selected && !isPending(selected) ? <p className="inline-note" role="status">
            {taskMessage(selected)}
          </p> : null}
          {detail.status === "loading" && !selected ? <Spinner label="正在读取任务详情" /> : null}
          {detail.status === "error" ? <ErrorState error={detail.error} onRetry={reloadDetail} compact /> : null}
          {selected ? (
            <dl className="facts-grid">
              <div className="fact"><dt>类型</dt><dd>{taskName(selected)}</dd></div>
              <div className="fact"><dt>对象</dt><dd>{instanceName}</dd></div>
              <div className="fact"><dt>状态</dt><dd>{STATES[selected.state]}</dd></div>
              {selected.state === "running" ? <div className="fact"><dt>当前阶段</dt><dd>{taskPhase(selected)}</dd></div> : null}
              {progress ? <div className="fact"><dt>进度</dt><dd>{progress}</dd></div> : null}
              {elapsed ? <div className="fact"><dt>记录用时（含等待）</dt><dd>{elapsed}</dd></div> : null}
              <div className="fact"><dt>创建时间</dt><dd>{new Date(selected.createdAtMs).toLocaleString()}</dd></div>
              <div className="fact"><dt>{isPending(selected) ? "更新时间" : "结束记录时间"}</dt><dd>{new Date(selected.updatedAtMs).toLocaleString()}</dd></div>
            </dl>
          ) : null}
          {selected && <details className="task-reference">
            <summary>{selected.state === "failed" && selected.errorCode ? "任务编号与错误码" : "任务编号"}</summary>
            <p><code className="instance-task-id">{selected.id}</code></p>
            {selected.state === "failed" && selected.errorCode ? <p><code>{selected.errorCode}</code></p> : null}
          </details>}
          <div className="instance-section-links">
            <Button variant="ghost" onClick={() => onOpenTask()}>关闭详情</Button>
            {destination && repairs?.[destination] && <Button onClick={repairs[destination]}>
              {destinationLabels[destination][selected?.state === "failed" ? "repair" : "visit"]}
            </Button>}
            {selected && onOpenLogs ? <Button variant="secondary" onClick={onOpenLogs}>查看本实例日志</Button> : null}
          </div>
        </section>
      ) : null}
      <section aria-labelledby="instance-task-list-title">
        <h2 id="instance-task-list-title" className="section-title" tabIndex={-1} ref={listHeading}>本实例任务</h2>
        <div className="instance-section-links">
          <label className="console__filter">
            任务状态
            <select aria-label="任务状态" value={filter} onChange={(event) => {
              setFilter(event.target.value as InstanceTaskState | "");
              setCursors([]);
            }}>
              <option value="">全部</option>
              {Object.entries(STATES).map(([state, label]) => <option key={state} value={state}>{label}</option>)}
            </select>
          </label>
          <Button variant="ghost" onClick={() => { reloadPage(); if (taskId) reloadDetail(); }} disabled={pendingPage}>
            <IconRefresh size={14} /> 刷新任务
          </Button>
        </div>
        {pendingPage && !page.data ? <Spinner label="正在读取本实例任务" /> : null}
        {page.status === "error" ? <ErrorState error={page.error} onRetry={reloadPage} compact /> : null}
        {page.status === "success" && items.length === 0 ? (
          <EmptyState title={filter ? "没有符合状态的任务" : "本实例暂无任务"} />
        ) : null}
        {items.length > 0 ? (
          <ul className="instance-task-list" role="list">
            {items.map(task => (
              <li key={task.id} className="instance-task-row" data-selected={task.id === taskId || undefined}>
                <button type="button" className="instance-task-row__type"
                  aria-expanded={task.id === taskId}
                  aria-controls={task.id === taskId ? "instance-task-detail" : undefined}
                  onClick={() => onOpenTask(task.id === taskId ? undefined : task.id)}>
                  {taskName(task)} <IconChevronRight size={14} aria-hidden="true" />
                </button>
                <span className="instance-task-row__object" title={instanceName}>{instanceName}</span>
                <span className="instance-task-row__status" data-state={task.state}>{STATES[task.state]}</span>
                <span className="instance-task-row__summary"><TaskSummary task={task} /></span>
                <time title={new Date(task.updatedAtMs).toLocaleString()} dateTime={new Date(task.updatedAtMs).toISOString()}>
                  {taskTimeFormat.format(task.updatedAtMs)}
                </time>
              </li>
            ))}
          </ul>
        ) : null}
        {cursors.length || page.data?.nextCursor ? (
          <div className="instance-section-links">
            <Button variant="ghost" disabled={!cursor || pendingPage} onClick={() => setCursors(old => old.slice(0, -1))}>上一页</Button>
            <Button variant="ghost" disabled={!page.data?.nextCursor || pendingPage} onClick={() => {
              const next = page.data?.nextCursor;
              if (next) setCursors(old => [...old, next]);
            }}>下一页</Button>
          </div>
        ) : null}
      </section>
    </>
  );
}
