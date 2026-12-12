import { useEffect, useRef, useState } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceTask, InstanceTaskState } from "../../api/instance-tasks";
import { useAsync } from "../../app/hooks";
import { Button, EmptyState, ErrorState, Spinner, formatBytes } from "../../components/primitives";
import { IconChevronRight, IconRefresh } from "../../components/icons";

export const STATES: Record<InstanceTaskState, string> = {
  queued: "排队中",
  running: "进行中",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const KINDS: Record<string, string> = {
  "instance.clone": "克隆实例",
  "runtime.provision": "配置 Java",
  "sources.core": "安装核心",
  "core.install": "安装核心",
  "core.installer.download": "下载核心安装器",
  "core.installer.install": "运行核心安装器",
  "components.install": "安装组件",
  "components.upgrade": "升级组件",
  "components.remove": "移除组件",
  "storage.snapshot.create": "创建备份",
  "storage.restore": "恢复备份",
  "migration.publish": "发布迁移",
  "migration.rollback-published": "回滚已发布迁移",
};

const PHASES: Record<string, string> = {
  queued: "等待执行", running: "执行中", discover: "查找发行包", download: "下载",
  downloading: "下载", "pack-download": "下载整合包", "pack-inspect": "检查整合包",
  inspect: "检查源文件", copy: "复制到暂存", preflight: "预检", extract: "解压", activate: "激活", resolve: "解析资源",
  install: "安装", installing: "安装", installed: "安装完成", upgrading: "升级",
  verify: "校验", bind: "绑定", published: "已发布", done: "完成",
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

function taskProgress(task: InstanceTask) {
  if (task.transfer) {
    return task.transfer.totalBytes === null
      ? formatBytes(task.transfer.bytes)
      : [formatBytes(task.transfer.bytes), formatBytes(task.transfer.totalBytes)].join(" / ");
  }
  return task.progress ? [task.progress.done, task.progress.total].join(" / ") : null;
}

export function TaskSummary({ task }: { task: InstanceTask }) {
  if (task.state === "failed") return <span className="instance-task-row__failure">
    {task.errorCode && ERROR_LABELS[task.errorCode] ? <span>{ERROR_LABELS[task.errorCode]} · </span> : null}
    {task.errorCode ? <code>{task.errorCode}</code> : "查看详情"}
  </span>;
  if (task.state === "queued" || task.state === "cancelled") return null;
  const progress = task.state === "running" ? taskProgress(task) : null;
  const phase = task.phase && task.phase !== "running" && task.phase !== "done" ? PHASES[task.phase] ?? task.phase : null;
  return phase || progress ? <>{[phase, progress].filter(Boolean).join(" · ")}</> : null;
}

export function taskName(task: InstanceTask) {
  return KINDS[task.kind] ?? task.kind;
}

function isPending(task: InstanceTask | null) {
  return task?.state === "queued" || task?.state === "running";
}

export function InstanceTasksPanel({ api, instanceId, instanceName, taskId, onOpenTask, onOpenLogs, repairs }: {
  repairs?: Partial<Record<"java" | "core" | "components" | "archive", () => void>>;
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
  const [page, reloadPage] = useAsync(() => api.listInstanceTasks(instanceId, { limit: 20, state: filter || undefined, cursor }), [api, instanceId, filter, cursor]);
  const [detail, reloadDetail] = useAsync(async () => {
    if (!taskId) return null;
    const { operation } = await api.getInstanceTask(instanceId, taskId);
    if (operation.id !== taskId || operation.instanceId !== instanceId) throw new Error("找不到当前实例的这项任务");
    return operation;
  }, [api, instanceId, taskId]);
  const heading = useRef<HTMLHeadingElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const focusedTask = useRef<string | undefined>(undefined);
  const items = page.data?.items.filter(task => task.instanceId === instanceId) ?? [];
  const selected = detail.data?.id === taskId && detail.data?.instanceId === instanceId ? detail.data : null;
  const repair = selected?.state !== "failed" ? null
    : selected.kind === "runtime.provision" ? "java"
    : selected.kind.startsWith("components.") ? "components"
    : selected.kind.startsWith("storage.") ? "archive"
    : selected.kind.startsWith("core.") || selected.kind === "sources.core" ? "core" : null;
  const shouldRefreshDetail = isPending(selected);
  const shouldRefreshPage = !cursor || items.some(isPending);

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

  useEffect(() => {
    if (page.status !== "success" || !shouldRefreshPage) return;
    const timer = setTimeout(reloadPage, 5000);
    return () => clearTimeout(timer);
  }, [page.loadedAtMs, page.status, reloadPage, shouldRefreshPage]);

  useEffect(() => {
    if (detail.status !== "success" || !shouldRefreshDetail) return;
    const timer = setTimeout(reloadDetail, 3000);
    return () => clearTimeout(timer);
  }, [detail.loadedAtMs, detail.status, reloadDetail, shouldRefreshDetail]);

  const pendingPage = page.status === "loading";
  return (
    <>
      {taskId ? (
        <section className="binding-card" id="instance-task-detail" aria-labelledby="instance-task-detail-title">
          <h2 id="instance-task-detail-title" className="section-title" tabIndex={-1} ref={heading}>任务详情</h2>
          {selected?.errorCode && ERROR_LABELS[selected.errorCode] && <p className="inline-note" role="status">
            {ERROR_LABELS[selected.errorCode]}
          </p>}
          {detail.status === "loading" && !selected ? <Spinner label="正在读取任务详情" /> : null}
          {detail.status === "error" ? <ErrorState error={detail.error} onRetry={reloadDetail} compact /> : null}
          {selected ? (
            <dl className="facts-grid">
              <div className="fact"><dt>类型</dt><dd>{taskName(selected)}</dd></div>
              <div className="fact"><dt>对象</dt><dd>{instanceName}</dd></div>
              <div className="fact"><dt>状态</dt><dd>{STATES[selected.state]}</dd></div>
              {selected.phase ? <div className="fact"><dt>阶段</dt><dd>{PHASES[selected.phase] ?? selected.phase}</dd></div> : null}
              {selected.progress || selected.transfer ? <div className="fact"><dt>进度</dt><dd>{taskProgress(selected)}</dd></div> : null}
              {selected.errorCode ? <div className="fact"><dt>错误码</dt><dd className="mono">{selected.errorCode}</dd></div> : null}
              <div className="fact"><dt>创建时间</dt><dd>{new Date(selected.createdAtMs).toLocaleString()}</dd></div>
              <div className="fact"><dt>更新时间</dt><dd>{new Date(selected.updatedAtMs).toLocaleString()}</dd></div>
            </dl>
          ) : null}
          {selected && <details className="task-reference"><summary>任务编号</summary><code className="instance-task-id">{selected.id}</code></details>}
          <div className="instance-section-links">
            <Button variant="ghost" onClick={() => onOpenTask()}>关闭详情</Button>
            {repair && repairs?.[repair] && <Button onClick={repairs[repair]}>
              {{ java: "重新检查 Java", core: "检查核心", components: "检查组件", archive: "查看存档" }[repair]}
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
