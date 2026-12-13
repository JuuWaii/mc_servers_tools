import { javaRebindMessage } from "../library/javaRebind";
import type { InstanceTask, InstanceTaskState } from "../../api/instance-tasks";
import { useEffect, useRef } from "react";
import type { ApiClient } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";
import { useVisibleRead } from "../../app/useVisibleRead";
import { Button, ErrorState, Spinner, formatRelative } from "../../components/primitives";
import { LocalEulaInstructions } from "./LocalEulaInstructions";
import { repairFor, repairLabel, type Repairs, type StartupCheck } from "./useStartupCheck";
import { STATES, TaskSummary, taskName } from "./InstanceTasksPanel";

export function canOperate(meta: Meta | null) {
  return !!meta && (meta.canOperateInstances ?? meta.canPrepareCore) !== false;
}

const requirements: Record<string, string> = {
  JAVA_BINDING_READY: "选择与此游戏版本匹配的 Java",
  JAVA_LOADER_COMPATIBLE: "更换与加载器兼容的 Java",
  CORE_RECEIPT_PRESENT: "安装或验证服务端核心",
  PORT_CONFIGURED: "为服务器分配游戏端口",
  COMPONENT_JOURNAL_CLEAR: "上次组件变更尚未完成，请检查组件与备份",
  MIGRATION_NOT_ACTIVE: "处理未完成的迁移",
  GENERATION_NOT_PENDING: "请核实迁移恢复状态",
  INSTANCE_STOPPED: "等待服务器完全停止",
};

export function LaunchChecklist({ instance, check, meta, repairs }: {
  instance: InstanceDetail; meta: Meta; check: StartupCheck; repairs: Repairs;
}) {
  const { data, loading, error, refresh } = check;
  if (!meta.capabilities.startupEligibility) return null;
  if (error) return <ErrorState error={error} onRetry={() => void refresh()} compact />;
  if (!data || data.instanceId !== instance.id || loading) return <Spinner label="检查开服条件" />;
  const missing = data.checks.filter(item => !item.ok)
    .sort((a, b) => Number(a.code === "EULA_CONSENT_PRESENT") - Number(b.code === "EULA_CONSENT_PRESENT"));
  const restore = missing.find(item => item.code === "STORAGE_RESTORE_CLEAR");
  if (restore) return <section className="launch-checks" aria-label="世界恢复">
    <div className="instance-line">
      <h2 className="section-title">请先核对世界恢复结果</h2>
      <Button variant="ghost" onClick={() => void refresh()}>重新检查</Button>
    </div>
    <p>{restore.reasonCode === "STORAGE_RESTORE_IN_PROGRESS"
      ? "恢复仍在进行，请等待任务完成。"
      : "尚未确认当前世界是否完整。请保留原世界、备份和暂存目录，联系本机管理员核对恢复记录。"}</p>
    {repairs.tasks && <Button onClick={repairs.tasks}>查看恢复任务</Button>}
  </section>;
  const ready = data.eligibility === "ready" && !!data.receipt && missing.length === 0;
  const operate = canOperate(meta);
  return <section className="launch-checks" data-ready={ready} aria-label="开服准备">
    <div className="instance-line">
      <h2 className="section-title">{ready ? "启动条件已核对" : "开服准备"}</h2>
      {missing.length > 0 && <span className="launch-checks__count">{missing.length} 项待处理</span>}
      <Button variant="ghost" onClick={() => void refresh()}>重新检查</Button>
    </div>
    {!operate ? <p className="section-hint">当前会话为只读，请联系有操作权限的管理员。</p>
      : !meta.capabilities.actions?.start ? <p className="section-hint">当前管理器未提供启动操作。</p>
      : ready ? <p className="section-hint">点「启动」核对本次使用的核心。启动时还会检查文件、内存和端口。</p>
      : !missing.length ? <p>暂时无法确认所有条件，请重新检查。</p> : null}
    {missing.map(({ code }) => {
      if (code === "EULA_CONSENT_PRESENT") return <LocalEulaInstructions key={code} instanceId={instance.id}
        compact allowConfirmation={operate && meta.localSession !== false} busy={loading} onRefresh={refresh} />;
      const rebind = code === "JAVA_BINDING_READY" ? javaRebindMessage(instance.javaBinding, missing) : null;
      const action = repairFor(code);
      const run = action && repairs[action];
      return <div className="instance-line launch-checks__step" key={code}>
        <span>{rebind ?? requirements[code] ?? "另有启动条件尚未满足，请检查实例状态"}</span>
        {action && run ? <Button onClick={run}>{repairLabel[action]}</Button>
          : operate && action ? <span className="section-hint">请在有权限的管理器中处理</span> : null}
      </div>;
    })}
  </section>;
}

export function ConnectionLine({ api, instance, meta, copy, logs }: {
  logs?: () => void;
  api: ApiClient; instance: InstanceDetail; meta: Meta; copy: (text: string) => void;
}) {
  const local = meta.localSession === true && ["127.0.0.1", "[::1]", "localhost"].includes(window.location.hostname);
  const verify = local && meta.capabilities.portStatus === true && instance.state === "running";
  function matchesPort(port: Awaited<ReturnType<ApiClient["getPortStatus"]>> | null) {
    return port?.listener === "owned" && port.listenPort === instance.port &&
      port.configuredPort === instance.port && !!instance.port;
  }
  const [port, refresh] = useVisibleRead(signal => api.getPortStatus(instance.id, signal),
    [api, instance.id, instance.port, instance.isolation.pid], {
      enabled: verify, interval: state => matchesPort(state.data) ? 15_000 : 5000,
    });
  const confirmed = verify && matchesPort(port.data);
  const message = port.status === "error" ? "无法读取端口状态，请检查管理器连接。"
    : !port.data ? "正在核对游戏端口…"
    : port.data.listener === "free" ? "进程已启动，正在等待游戏监听端口。"
    : port.data.listener === "occupied-or-unavailable" ? "端口被占用或无法确认归属，请检查启动日志。"
    : port.data.listener === "unconfigured" ? "未配置游戏端口，请停服后检查服务器属性。"
    : "暂未确认监听地址，配置端口与运行端口可能不一致。";
  const address = "127.0.0.1:" + instance.port;
  return <div className="instance-line connection-line">
    {confirmed ? <><span>本机连接 <code>{address}</code></span><Button onClick={() => copy(address)}>复制地址</Button></>
      : !local ? <span>游戏仅允许从服务器所在 Mac 本机连接，远程控制台地址不能用于加入游戏。</span>
      : !verify ? <span>当前管理器不支持核对监听端口。</span>
      : <><span>{message}</span>
        {logs && port.data?.listener === "occupied-or-unavailable" && <Button onClick={logs}>查看启动日志</Button>}
        <Button variant="ghost" disabled={port.status === "loading"} onClick={refresh}>检查端口</Button></>}
  </div>;
}

// Keep one relevant task visible while preparing a server. Only poll when an
// actual task is still active. The task page remains the full history.
function isActive(state: InstanceTaskState | undefined) {
  return state === "queued" || state === "running";
}

export function RecentPreparation({ api, id, revision, open, settled }: {
  api: ApiClient; id: string; revision: string; open: (id: string) => void; settled: () => void;
}) {
  const findLatest = (items: readonly InstanceTask[] | undefined) => items?.find(item =>
    item.instanceId === id && /^(runtime\.provision|core\.|sources\.core|instance\.clone|storage\.restore)/.test(item.kind));
  const [page, reload] = useVisibleRead(signal => api.listInstanceTasks(id, { limit: 10 }, signal),
    [api, id, revision], { interval: state => isActive(findLatest(state.data?.items)?.state) ? 1800 : undefined });
  const latest = findLatest(page.data?.items);
  const watching = useRef<string | null>(null);
  const onSettled = useRef(settled);
  onSettled.current = settled;
  useEffect(() => {
    if (!latest) return;
    if (isActive(latest.state)) watching.current = latest.id;
    else if (watching.current === latest.id) {
      watching.current = null;
      onSettled.current();
    }
  }, [latest]);
  if (page.status === "error") return <Button variant="ghost" onClick={reload}>重新读取准备任务</Button>;
  if (!latest) return null;
  return <div className="instance-line recent-task">
    <span role="status">{taskName(latest)} · {STATES[latest.state]} <TaskSummary task={latest} /></span>
    <button type="button" className="linkish" onClick={() => open(latest.id)}>任务详情 · {formatRelative(latest.updatedAtMs)}</button>
  </div>;
}
