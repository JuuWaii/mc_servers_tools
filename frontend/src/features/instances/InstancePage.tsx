// 单实例工作区：概览（真实数据）+ 页签能力门禁 + R10 Java 绑定 + R11 隔离与信任边界。
import { coreLabel } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";
import { javaRebindMessage } from "../library/javaRebind";
import { ClientPack } from "../client-pack/ClientPack";
import { BindingDialog } from "./BindingDialog";
import { ConnectionLine, LaunchChecklist, RecentPreparation, canOperate } from "./InstanceOverview";
import { FabricServer, fabricReceipt, useFabricPreparation } from "./FabricServer";
import { PrepareRepair } from "./PrepareRepair";
import { ExitAdvice } from "./ExitAdvice";
import { repairFor, useStartupCheck, type Repair, type Repairs } from "./useStartupCheck";
import { InstanceActions } from "./InstanceActions";
import { InstanceMemoryPanel } from "./InstanceMemoryPanel";
import { PlayerConsolePanel } from "../players/PlayerConsolePanel";
import { MigrationPanel } from "../migrations/MigrationPanel";
import { CorePanel } from "../core/CorePanel";
import { MetricsPanel } from "../metrics/MetricsPanel";
import { CloneInstance } from "./CloneInstance";
import { RenameInstance } from "./RenameInstance";
import { DeleteInstanceDialog } from "./DeleteInstanceDialog";
import { InstanceTasksPanel } from "./InstanceTasksPanel";
import type { AsyncState } from "../../app/hooks";
import { TAB_IDS, type InstanceFocus, type TabId } from "../../app/router";
import type { ApiClient } from "../../api/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useInstanceMenu, type InstanceMenuAction } from "./instanceMenu";
import { CapabilityNotice, ErrorState, Spinner, StatusPill, TrustBoundaryNote, formatRelative } from "../../components/primitives";
import { ServerIsland } from "../../components/WorldArt";
import { IconArchive, IconCoffee, IconCube, IconRefresh, IconChevronRight, IconSliders, IconServers } from "../../components/icons";
import { Tabs } from "../../components/tabs";
import { Button } from "../../components/primitives";
import { TAB_LABEL, canOpenTab } from "./instanceTabs";
import { deferredPanel } from "../../app/deferredPanel";
import "./instance-workspace.css";

const ArchivePanel = deferredPanel(() => import("../archive/ArchivePanel").then(m => m.ArchivePanel));
const ComponentsPanel = deferredPanel(() => import("../components/ComponentsPanel").then(m => m.ComponentsPanel));
const ConfigPanel = deferredPanel(() => import("../config/ConfigPanel").then(m => m.ConfigPanel));
const ServerPropertiesPanel = deferredPanel(() => import("../config/ServerPropertiesPanel").then(m => m.ServerPropertiesPanel));

const TAB_DISABLED_REASON: Record<TabId, string> = {
  overview: "",
  console: "当前管理器未提供日志或终端",
  components: "当前管理器未提供组件管理",
  config: "当前管理器未提供配置文件读写",
  properties: "当前后端未提供服务器属性编辑",
  archive: "当前后端未提供存档或存取调度",
  tasks: "当前后端版本未提供实例任务查询",
};

const SECTION_TARGETS = {
  prepare: "instance-prepare-title",
  core: "instance-core-title",
  java: "instance-java-title",
  memory: "instance-memory-fold",
  client: "instance-client-title",
  players: "online-players-title",
  logs: "instance-logs-title",
};

function reveal(id: string) {
  const node = document.getElementById(id);
  if (!node) return;
  const container = node.closest("details");
  if (container) container.open = true;
  node.focus({ preventScroll: true });
  node.scrollIntoView?.({ block: id === SECTION_TARGETS.core ? "start" : "nearest" });
}

export function InstancePage({
  api,
  tab,
  focus,
  meta,
  state,
  reload,
  onBack,
  onTabChange,
  onNotify,
  onDeleted,
  onRenamed,
}: {
  api: ApiClient;
  tab: TabId;
  focus?: InstanceFocus;
  meta: Meta | null;
  state: AsyncState<InstanceDetail>;
  reload: () => void;
  onBack: () => void;
  onTabChange: (tab: TabId, focus?: InstanceFocus) => void;
  onNotify: (message: string) => void;
  onDeleted: (message: string) => void;
  onRenamed?: () => void;
}) {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [taskForLog, setTaskForLog] = useState<string>();
  const instance = state.data;
  const reviewStart = useRef<() => void>(null);
  const preparation = useRef<HTMLDivElement>(null);
  const focusPreparation = () => preparation.current?.focus({ preventScroll: true });
  const check = useStartupCheck(api, instance, meta);
  const [taskRevision, setTaskRevision] = useState("");
  const restoreBlocked = check.data?.checks.some(item => item.code === "STORAGE_RESTORE_CLEAR" && !item.ok) === true;
  const operate = canOperate(meta);
  const receipt = instance && !restoreBlocked && !check.error && operate && state.status !== "error"
    ? fabricReceipt(instance, meta, check.data) : null;
  const fabric = useFabricPreparation(api, instance?.id, receipt, task => setTaskRevision(task.id + task.state));
  const returnToFabric = useRef<string | null>(null);
  useEffect(() => {
    if (!returnToFabric.current) return;
    if (returnToFabric.current !== instance?.id || tab !== "overview" || check.error || !operate || restoreBlocked) {
      returnToFabric.current = null;
      return;
    }
    if (instance.state === "crashed" || check.loading) return;
    returnToFabric.current = null;
    if (instance.stateReason === "repair-after-crash" && receipt) reveal("fabric-preparation");
  }, [instance?.id, instance?.state, instance?.stateReason, tab, check.loading, check.error, operate, restoreBlocked, receipt]);
  const section = focus?.kind;
  useEffect(() => {
    if (!section || section === "log" || section === "task" || !instance) return;
    const frame = requestAnimationFrame(() => reveal(SECTION_TARGETS[section]));
    return () => cancelAnimationFrame(frame);
  }, [section, instance?.id]);

  const openSection = useCallback((targetTab: TabId, target: keyof typeof SECTION_TARGETS) => {
    if (section === target && tab === targetTab) {
      requestAnimationFrame(() => reveal(SECTION_TARGETS[target]));
    } else {
      onTabChange(targetTab, { kind: target });
    }
  }, [section, tab, onTabChange]);

  const capabilityOf = (candidate: TabId) => canOpenTab(meta, candidate);

  const menuActions: InstanceMenuAction[] = ["overview"];
  if (capabilityOf("console")) menuActions.push("players");
  if (meta?.capabilities.logs) menuActions.push("logs");
  if (capabilityOf("tasks")) menuActions.push("tasks");
  if (meta?.capabilities.core?.plan) menuActions.push("core");
  if (meta?.capabilities.javaBinding) menuActions.push("java");
  if (capabilityOf("properties")) menuActions.push("properties");
  if (tab === "console" && taskForLog && capabilityOf("tasks")) menuActions.push("returnTask");
  const performMenuAction = useCallback((action: InstanceMenuAction) => {
    if (action === "overview" || action === "tasks" || action === "properties") {
      onTabChange(action);
    } else if (action === "returnTask") {
      if (taskForLog) onTabChange("tasks", { kind: "task", id: taskForLog });
    } else {
      if (action === "logs" && tab === "tasks" && focus?.kind === "task") setTaskForLog(focus.id);
      openSection(action === "players" || action === "logs" ? "console" : "overview", action);
    }
  }, [onTabChange, openSection, taskForLog, tab, focus]);
  const nativeMenu = useInstanceMenu(instance?.id, instance?.name, menuActions, performMenuAction);

  const [bindingOpen, setBindingOpen] = useState(false);
  const resumePreparation = useRef(false);
  useEffect(() => {
    if (bindingOpen || !resumePreparation.current) return;
    resumePreparation.current = false;
    // The dialog usually restores its opener. A successful binding removes
    // that button, so keep keyboard navigation on the next unresolved step.
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) reveal(SECTION_TARGETS.prepare);
    });
    return () => cancelAnimationFrame(frame);
  }, [bindingOpen]);
  const tabItems = TAB_IDS.map((candidate) => ({
    id: candidate,
    label: TAB_LABEL[candidate],
    disabled: candidate !== "overview" && !capabilityOf(candidate),
    disabledReason: TAB_DISABLED_REASON[candidate],
  }));

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(`已复制${label}`);
    } catch {
      onNotify("复制失败：当前环境不允许访问剪贴板");
    }
  }

  if (state.status === "loading" && !instance) {
    return (
      <div className="center-block">
        <Spinner label="正在加载实例详情" />
      </div>
    );
  }
  if (state.status === "error") {
    return <ErrorState error={state.error} onRetry={reload} />;
  }
  if (!instance) {
    return <ErrorState error={new Error("实例不存在")} onRetry={reload} />;
  }

  const rebind = javaRebindMessage(instance.javaBinding, check.loading ? undefined : check.data?.checks);
  const running = instance.state === "running";
  const launchable = instance.state === "stopped" || instance.state === "crashed";
  const refresh = () => { reload(); void check.refresh(); };
  const openFold = (id: string) => {
    if (tab !== "overview") onTabChange("overview");
    requestAnimationFrame(() => reveal(id));
  };
  const repairs: Repairs = {
    java: operate && meta?.capabilities.javaBinding ? () => setBindingOpen(true) : undefined,
    core: operate && meta?.canPrepareCore !== false && meta?.capabilities.core?.plan && meta.capabilities.core.install !== false
      ? () => openSection("overview", "core") : undefined,
    properties: capabilityOf("properties") ? () => onTabChange("properties") : undefined,
    components: capabilityOf("components") ? () => onTabChange("components") : undefined,
    logs: meta?.capabilities.logs ? () => openSection("console", "logs") : undefined,
    tasks: capabilityOf("tasks") ? () => onTabChange("tasks") : undefined,
    memory: meta?.capabilities.instanceMemory ? () => openFold("instance-memory-fold") : undefined,
    migration: meta?.capabilities.migrations ? () => openFold("instance-migration-fold") : undefined,
  };
  // Keep a single shortcut for checks that already offer the same destination.
  const shortcut = (target: Repair, jump = repairs[target]) => {
    const listed = !restoreBlocked && repairs[target] &&
      check.data?.checks.some(item => !item.ok && repairFor(item.code) === target);
    return listed ? undefined : jump;
  };
  return (
    <section className="page instance-workspace" aria-labelledby="instance-title">
      <nav className="breadcrumbs" aria-label="面包屑">
        <button type="button" className="linkish" onClick={onBack}>
          实例
        </button>
        <IconChevronRight size={12} />
        <span className="instance-crumb" title={instance.name}>{instance.name}</span>
        <IconChevronRight size={12} />
        <span>{TAB_LABEL[tab]}</span>
      </nav>

      <header className="instance-header">
        <div className="instance-header__main">
          <ServerIsland id={instance.id} />
          <div className="instance-header__title-row">
            <h1 id="instance-title" className="page__title" title={instance.name}>
              {instance.name}
            </h1>
            <StatusPill state={instance.state} reason={instance.stateReason} />
            {operate && meta?.canRenameInstance && instance.nameEtag && <RenameInstance key={instance.id}
              api={api} instance={instance} refresh={() => { reload(); onRenamed?.(); }} onNotify={onNotify} />}
          </div>
          <p className="instance-header__facts">
            <span>{coreLabel(instance)}</span>
            <span>Minecraft {instance.mcVersion}</span>
            <span className="instance-header__port">端口 {instance.port ?? "未分配"}</span>
            {operate && capabilityOf("properties") && tab !== "properties" ? <button className="linkish" type="button" onClick={() => onTabChange("properties")}>{running ? "查看端口" : "修改端口"}</button> : null}
            <span>更新于 {formatRelative(instance.updatedAtMs)}</span>
          </p>
        </div>
        <InstanceActions key={instance.id}
          reviewStart={reviewStart}
          fabric={fabric}
          check={check}
          repairs={repairs}
          onOpenCore={repairs.core}
          api={api}
          instance={instance}
          meta={meta}
          onChanged={reload}
          onNotify={onNotify}
          onOpenBinding={() => setBindingOpen(true)}
          onOpenDelete={restoreBlocked || meta?.canDeleteInstance === false ? undefined : () => setDeleteOpen(true)}
        >
          <Button onClick={refresh} variant="ghost" title="重新读取详情（不会重启实例）">
            <IconRefresh size={14} /> 刷新
          </Button>
          {meta?.canCloneInstance && !restoreBlocked && <CloneInstance key={instance.id} api={api} instance={instance} core={meta.capabilities.core} />}
        </InstanceActions>
      </header>

      <Tabs items={tabItems} activeId={tab} onChange={(next) => onTabChange(next as TabId)} />

      {instance.state === "crashed" && !restoreBlocked && operate && instance.repairRevision &&
        /^[a-f0-9]{32}$/.test(instance.repairRevision) && tab !== "console" && tab !== "tasks" &&
        <PrepareRepair key={instance.id + ":" + instance.repairRevision}
          api={api} instanceId={instance.id} name={instance.name} revision={instance.repairRevision} refresh={refresh}
          onPrepared={tab === "overview" && instance.exitDiagnosis?.code === "fabric-download-timeout"
            ? () => { returnToFabric.current = instance.id; } : undefined} />}

      {tab === "overview" ? (
        <div id="panel-overview" role="tabpanel" aria-labelledby="tab-overview" className="tab-panel">
          {instance.state === "crashed" && <ExitAdvice key={instance.id} diagnosis={instance.exitDiagnosis}
            logs={repairs.logs ? seq => seq === null ? repairs.logs?.() : onTabChange("console", { kind: "log", seq }) : undefined}
            targets={{
              properties: shortcut("properties"),
              memory: shortcut("memory"),
              java: meta?.capabilities.javaBinding ? shortcut("java", () => openSection("overview", "java")) : undefined,
              components: shortcut("components"),
              core: restoreBlocked ? undefined : shortcut("core"),
              prepare: !restoreBlocked && meta?.capabilities.startupEligibility ? () => openSection("overview", "prepare") : undefined,
              disk: meta?.capabilities.metrics ? () => openFold("instance-metrics-fold") : undefined,
            }} />}
          {instance.state === "stopped" && instance.stateReason === "stop-save-confirmed" &&
            <p className="section-hint" role="status">上次停服已确认世界保存。</p>}
          {((instance.state === "stopped" && ["stop-save-unconfirmed", "stop-forced", "repair-after-crash"].includes(instance.stateReason ?? "")) ||
            (running && instance.stateReason === "stop-write-failed")) && <div className="instance-line instance-interrupted" role="status">
            <strong>{running ? "停服命令发送失败，进程仍在运行" : instance.stateReason === "stop-forced"
              ? "上次强制结束，未确认世界保存" : instance.stateReason === "repair-after-crash"
              ? "已进入停服维护，上次退出时未确认世界保存" : "进程已退出，未确认世界保存"}</strong>
            {repairs.logs && <Button onClick={repairs.logs}>查看停服日志</Button>}
          </div>}
          {launchable && meta?.capabilities.startupEligibility && <div id={SECTION_TARGETS.prepare} ref={preparation} tabIndex={-1}>
            {/* A fresh eligibility read replaces the buttons. Keep the focus
                target alive so Escape and Tab return to the current step. */}
            <LaunchChecklist instance={instance} meta={meta} repairs={repairs}
              check={{ ...check, refresh: () => { focusPreparation(); return check.refresh(); } }}
              onReview={() => { focusPreparation(); reviewStart.current?.(); }} />
            {fabric && <FabricServer key={[instance.id, fabric.receipt.id, fabric.receipt.fingerprint].join(":")}
              preparation={fabric} disabled={check.loading} />}
          </div>}
          {running && meta && <ConnectionLine key={`port-${instance.id}-${instance.isolation.pid}-${instance.port}`} api={api} logs={repairs.logs} instance={instance} meta={meta}
            copy={text => void copy(text, "本机连接地址")} />}
          {!running && !launchable && <div className="instance-line" role="status">
            <span>{{ starting: "正在启动，等待服务器就绪", stopping: instance.stateReason === "kill-requested" ? "已请求强制结束，等待进程退出" : "正在保存并停止服务器，请等待进程退出", installing: "正在安装实例",
              restoring: "正在恢复存档", unknown: "暂时无法确认进程状态" }[instance.state as "starting" | "stopping" | "installing" | "restoring" | "unknown"]}</span>
            {repairs.logs && <Button onClick={repairs.logs}>查看日志</Button>}
          </div>}
          {capabilityOf("tasks") && !running && <RecentPreparation key={`tasks-${instance.id}`} api={api} id={instance.id}
            revision={taskRevision} settled={refresh} open={id => onTabChange("tasks", { kind: "task", id })} />}
          {nativeMenu || !running ? null : <nav className="instance-section-links" aria-label="实例概览快捷入口">
            {capabilityOf("console") && <Button variant="ghost" onClick={() => openSection("console", "players")}>查看玩家</Button>}
            {repairs.logs && <Button variant="ghost" onClick={repairs.logs}>查看日志</Button>}
            {repairs.tasks && <Button variant="ghost" onClick={repairs.tasks}>查看任务</Button>}
          </nav>}
          {running && <MetricsPanel onStateMismatch={reload} key={`metrics-${instance.id}`} api={api} instance={instance} available={meta?.capabilities.metrics === true} />}
          {meta?.canOperateInstances && <div id={SECTION_TARGETS.client} tabIndex={-1}>
            <ClientPack key={instance.id} instance={instance} kit={meta.capabilities.clientPackKit === true}
              kitMods={meta.capabilities.clientPackKitMods === true}
              reference={meta.capabilities.clientPackReference === true}
              discoveryApi={meta.capabilities.clientPackDiscovery === true && meta.localSession === true ? api : undefined}
              referenceShare={meta.capabilities.clientPackReferenceShare === true && meta.localSession === true}
              shareApi={meta.canManagePackShares === true && meta.localSession !== false ? api : undefined} />
          </div>}
          <div className="instance-settings">
            {!restoreBlocked && meta?.capabilities.core?.plan && <details className="instance-fold">
              <summary id={SECTION_TARGETS.core}><IconCube />核心安装 <span>{coreLabel(instance)} · {instance.mcVersion}{check.data?.receipt ? " · 已准备" : ""}</span></summary>
              <CorePanel hasReceipt={!!check.data?.receipt} api={api} meta={meta} instance={instance} onNotify={onNotify} onTask={task => {
                setTaskRevision(task.id + task.state);
                if (task.state === "succeeded") refresh();
              }} />
              {launchable && meta.capabilities.startupEligibility &&
                <Button onClick={() => openSection("overview", "prepare")}>返回开服准备</Button>}
            </details>}
            <details className="instance-fold">
              <summary id={SECTION_TARGETS.java}><IconCoffee />Java 绑定 <span>{rebind ? "需重新绑定" : instance.javaBinding?.version ?? "尚未绑定"}</span></summary>
              <JavaBindingPanel rebind={rebind} meta={meta} instance={instance} onOpenDialog={() => setBindingOpen(true)} onNotify={onNotify} />
            </details>
            {meta?.capabilities.instanceMemory && <details className="instance-fold">
              <summary id="instance-memory-fold"><IconSliders />内存设置</summary>
              <InstanceMemoryPanel key={instance.id} api={api} instance={instance} />
            </details>}
            {!restoreBlocked && meta?.capabilities.migrations && <details className="instance-fold">
              <summary id="instance-migration-fold"><IconArchive />版本迁移与回退</summary>
              <MigrationPanel api={api} meta={meta} instance={instance}
                onPublished={() => { refresh(); onNotify("核心迁移已发布"); }}
                onRolledBack={() => { refresh(); onNotify("旧核心与存档已恢复"); }} />
            </details>}
            {!running && <details className="instance-fold">
              <summary id="instance-metrics-fold"><IconServers />运行指标</summary>
              <MetricsPanel key={`metrics-${instance.id}`} api={api} instance={instance} available={meta?.capabilities.metrics === true} />
            </details>}
            <details className="instance-fold">
              <summary><IconServers />实例信息与诊断</summary>
          <p className="instance-header__id">
            实例 ID：<code>{instance.id}</code>
            <Button variant="ghost" onClick={() => void copy(instance.id, "实例 ID")} title="复制实例 ID">
              复制 ID
            </Button>
          </p>
          <dl className="facts-grid"><Fact label="实例名称" value={instance.name} /><Fact label="状态说明" value={instance.stateReason === "repair-after-crash" ? "异常退出后已进入停服维护" : instance.stateReason ?? "—"} /></dl>
          <h2 className="section-title">启动环境</h2>
          {instance.effectiveLaunchPlan ? (
            <dl className="facts-grid">
              <Fact label="解析时间" value={formatRelative(instance.effectiveLaunchPlan.resolvedAtMs)} />
              <Fact label="启动参数摘要" value={instance.effectiveLaunchPlan.argvHash} />
              <Fact label="工作目录" value={instance.effectiveLaunchPlan.cwd} />
              <Fact label="环境策略" value={instance.effectiveLaunchPlan.envPolicy} />
              <Fact label="临时目录" value={instance.effectiveLaunchPlan.tmpDir} />
              <Fact label="崩溃转储" value={instance.effectiveLaunchPlan.crashDumpPath} />
            </dl>
          ) : (
            <p className="section-hint">还没有可显示的启动计划。</p>
          )}

          <h2 className="section-title">进程与数据目录</h2>
          <dl className="facts-grid">
            <Fact label="数据根目录" value={instance.isolation.rootDir} mono />
            <Fact label="PID" value={instance.isolation.pid == null ? "未运行" : String(instance.isolation.pid)} />
            <Fact label="启动时间" value={formatRelative(instance.isolation.startedAtMs)} />
          </dl>
          <TrustBoundaryNote trustBoundary={instance.isolation.trustBoundary} note={instance.isolation.note ?? null} />

          <h2 className="section-title">能力状态</h2>
          <ul className="chip-list" aria-label="后端能力矩阵">
            {meta
              ? Object.entries<string | boolean>({
                  "创建实例": meta.capabilities.instances.create,
                  "实例列表": meta.capabilities.instances.list,
                  "实例详情": meta.capabilities.instances.get,
                  "事件流": meta.capabilities.events.sse,
                  "日志/终端": meta.capabilities.logs || meta.capabilities.console,
                  "配置读写": meta.capabilities.config,
                  "存档/备份": meta.capabilities.backups,
                  "Java 运行时": meta.capabilities.runtimes,
                  "远程访问": meta.capabilities.remote,
                  "静态托管": meta.capabilities.staticWeb,
                }).map(([label, enabled]) => (
                  <li key={label} className={enabled ? "chip chip--on" : "chip chip--off"}>
                    {label}：{enabled ? "可用" : "未提供"}
                  </li>
                ))
              : <li className="chip chip--off">正在检查功能</li>}
          </ul>
            </details>
          </div>
        </div>
      ) : !capabilityOf(tab) ? (
        <div id={`panel-${tab}`} role="tabpanel" aria-labelledby={`tab-${tab}`} className="tab-panel">
          <CapabilityNotice title={`${TAB_LABEL[tab]}页当前不可用`} detail={meta ? TAB_DISABLED_REASON[tab] : "正在读取后端能力"} />
        </div>
      ) : tab === "console" ? (
        <div id="panel-console" role="tabpanel" aria-labelledby="tab-console" className="tab-panel">
          {nativeMenu ? null : <nav className="instance-section-links" aria-label="玩家与终端快捷入口">
            <Button variant="ghost" onClick={() => onTabChange("overview")}>返回概览</Button>
            <Button variant="ghost" onClick={() => openSection("console", "players")}>定位玩家</Button>
            {meta?.capabilities.logs ? <Button variant="ghost" onClick={() => openSection("console", "logs")}>定位日志</Button> : null}
            {capabilityOf("tasks") ? <Button variant="ghost" onClick={() => onTabChange("tasks")}>查看任务</Button> : null}
            {capabilityOf("tasks") && taskForLog ? <Button variant="ghost" onClick={() => onTabChange("tasks", { kind: "task", id: taskForLog })}>返回任务详情</Button> : null}
          </nav>}
          <PlayerConsolePanel key={instance.id} api={api} meta={meta} instance={instance} onNotify={onNotify}
            logSequence={focus?.kind === "log" ? focus.seq : undefined}
            onLocateLog={seq => onTabChange("console", seq ? { kind: "log", seq } : { kind: "logs" })} />
        </div>
      ) : tab === "components" ? (
        <div id="panel-components" role="tabpanel" aria-labelledby="tab-components" className="tab-panel">
          <ComponentsPanel api={api} meta={meta} instance={instance} onNotify={onNotify} />
        </div>
      ) : tab === "archive" ? (
        <div id="panel-archive" role="tabpanel" aria-labelledby="tab-archive" className="tab-panel">
          <ArchivePanel restoreBlocked={restoreBlocked} onRestoreChange={() => void check.refresh()} key={instance.id} api={api} meta={meta} instance={instance} onNotify={onNotify} />
        </div>
      ) : tab === "config" ? (
        <div id="panel-config" role="tabpanel" aria-labelledby="tab-config" className="tab-panel">
          <ConfigPanel api={api} meta={meta} instance={instance} onNotify={onNotify} showPropertiesShortcut={!nativeMenu}
            onOpenServerProperties={capabilityOf("properties") ? () => onTabChange("properties") : undefined} />
        </div>
      ) : tab === "properties" ? (
        <div id="panel-properties" role="tabpanel" aria-labelledby="tab-properties" className="tab-panel">
          <ServerPropertiesPanel key={instance.id} api={api} instanceId={instance.id} instanceState={instance.state} onNotify={onNotify} onInstanceChanged={reload} />
        </div>
      ) : (
        <div id="panel-tasks" role="tabpanel" aria-labelledby="tab-tasks" className="tab-panel">
          {nativeMenu ? null : <nav className="instance-section-links" aria-label="任务快捷入口">
            <Button variant="ghost" onClick={() => onTabChange("overview")}>返回概览</Button>
            {capabilityOf("console") ? <Button variant="ghost" onClick={() => onTabChange("console", { kind: "players" })}>查看玩家</Button> : null}
            {meta?.capabilities.logs ? <Button variant="ghost" onClick={() => onTabChange("console", { kind: "logs" })}>查看日志</Button> : null}
          </nav>}
          <InstanceTasksPanel key={instance.id} api={api} instanceId={instance.id} instanceName={instance.name}
            taskId={focus?.kind === "task" ? focus.id : undefined}
            repairs={{ java: repairs.java, core: repairs.core, components: repairs.components, migration: repairs.migration,
              archive: capabilityOf("archive") ? () => onTabChange("archive") : undefined }}
            onOpenTask={id => onTabChange("tasks", id ? { kind: "task", id } : undefined)}
            onOpenLogs={!nativeMenu && meta?.capabilities.logs && focus?.kind === "task" ? () => {
              setTaskForLog(focus.id);
              onTabChange("console", { kind: "logs" });
            } : undefined} />
        </div>
      )}
      <DeleteInstanceDialog key={instance.nameEtag} open={deleteOpen} api={api} instance={instance}
        onClose={() => setDeleteOpen(false)}
        onDeleted={result => onDeleted(result.purged ? "实例与数据已永久删除。" : "实例已删除，数据保留在归档回收目录。")} />
      <BindingDialog warning={rebind && instance.javaBinding ? { id: instance.javaBinding.runtimeId, message: rebind } : undefined}
        open={bindingOpen} api={api} instanceId={instance.id} onClose={() => setBindingOpen(false)}
        onSaved={message => {
          resumePreparation.current = launchable && tab === "overview";
          onNotify(message);
          setTaskRevision(String(Date.now()));
          refresh();
        }} />
    </section>
  );
}

function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd className={mono ? "mono" : undefined}>{value}</dd>
    </div>
  );
}

function JavaBindingPanel({
  rebind,
  meta,
  instance,
  onOpenDialog,
  onNotify,
}: {
  meta: Meta | null;
  instance: InstanceDetail;
  rebind: string | null;
  onOpenDialog: () => void;
  onNotify: (message: string) => void;
}) {
  const { javaBinding, javaBindingRunning } = instance;
  const capability = canOperate(meta) && meta?.capabilities.javaBinding === true;

  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      onNotify("已复制 Java 绝对路径");
    } catch {
      onNotify("复制失败：当前环境不允许访问剪贴板");
    }
  }

  return (
    <div className="binding-grid">
      <BindingCard title="下次启动" emptyText="尚未绑定 Java" binding={javaBinding} onCopyPath={copyPath} />
      <BindingCard title="运行中实际" binding={javaBindingRunning} onCopyPath={copyPath} emptyText="无运行中的进程" />
      {javaBinding && javaBindingRunning && javaBinding.runtimeId !== javaBindingRunning.runtimeId ? (
        <p className="binding-grid__note binding-grid__note--warning" role="status">
          运行中与下次启动不一致：运行中实例的 Java 版本固定，切换只影响下一次启动。
        </p>
      ) : null}
      {rebind && <p className="binding-grid__note binding-grid__note--warning" role="status">
        {rebind}
      </p>}
      <div className="binding-grid__actions">
        <Button variant="secondary" onClick={onOpenDialog} disabled={!capability} disabledReason={"当前会话无法更改 Java 绑定"}>
          更改 Java 绑定
        </Button>
        <span className="field-hint">只影响下一次启动；不会修改系统 Java 或其它实例。</span>
      </div>
    </div>
  );
}

function BindingCard({
  title,
  binding,
  onCopyPath,
  emptyText = "暂无数据",
}: {
  title: string;
  binding: InstanceDetail["javaBinding"];
  onCopyPath: (path: string) => Promise<void>;
  emptyText?: string;
}) {
  if (!binding) {
    return (
      <div className="binding-card binding-card--empty">
        <p className="binding-card__title">{title}</p>
        <p className="binding-card__value">{emptyText}</p>
      </div>
    );
  }
  return (
    <div className="binding-card">
      <p className="binding-card__title">{title}</p>
      <p className="binding-card__value">
        {binding.vendor} {binding.version}
        {binding.build ? ` (${binding.build})` : ""}
      </p>
      <dl className="binding-card__facts">
        <div>
          <dt>运行时 ID</dt>
          <dd className="mono">{binding.runtimeId}</dd>
        </div>
        <div>
          <dt>架构</dt>
          <dd>{binding.arch}</dd>
        </div>
        <div>
          <dt>来源</dt>
          <dd>{binding.source}</dd>
        </div>
        <div>
          <dt>校验</dt>
          <dd>{binding.verified ? "已校验" : "未校验"}</dd>
        </div>
        <div className="binding-card__path">
          <dt>绝对路径</dt>
          <dd className="mono">{binding.absPath}</dd>
        </div>
        {binding.sha256 ? (
          <div className="binding-card__path">
            <dt>SHA-256</dt>
            <dd className="mono">{binding.sha256}</dd>
          </div>
        ) : null}
      </dl>
      <Button variant="ghost" onClick={() => void onCopyPath(binding.absPath)}>
        复制绝对路径
      </Button>
    </div>
  );
}
