// 单实例工作区：概览（真实数据）+ 页签能力门禁 + R10 Java 绑定 + R11 隔离与信任边界。
import { coreLabel } from "../../api/client";
import type { InstanceDetail, Meta } from "../../api/types";
import { BindingDialog } from "./BindingDialog";
import { InstanceActions } from "./InstanceActions";
import { InstanceMemoryPanel } from "./InstanceMemoryPanel";
import { PlayerConsolePanel } from "../players/PlayerConsolePanel";
import { ComponentsPanel } from "../components/ComponentsPanel";
import { ServerPropertiesPanel } from "../config/ServerPropertiesPanel";
import { ConfigPanel } from "../config/ConfigPanel";
import { MigrationPanel } from "../migrations/MigrationPanel";
import { ArchivePanel } from "../archive/ArchivePanel";
import { CorePanel } from "../core/CorePanel";
import { MetricsPanel } from "../metrics/MetricsPanel";
import { CloneInstance } from "./CloneInstance";
import { DeleteInstanceDialog } from "./DeleteInstanceDialog";
import { InstanceTasksPanel } from "./InstanceTasksPanel";
import type { AsyncState } from "../../app/hooks";
import { TAB_IDS, type InstanceFocus, type TabId } from "../../app/router";
import type { ApiClient } from "../../api/client";
import { useCallback, useEffect, useState } from "react";
import { useInstanceMenu, type InstanceMenuAction } from "./instanceMenu";
import { CapabilityNotice, ErrorState, MetricValue, Spinner, StatusPill, TrustBoundaryNote, formatRelative } from "../../components/primitives";
import { IconChevronRight, IconRefresh } from "../../components/icons";
import { Tabs } from "../../components/tabs";
import { Button } from "../../components/primitives";
import "./instance-workspace.css";

const TAB_LABEL: Record<TabId, string> = {
  overview: "概览",
  console: "玩家与终端",
  components: "组件",
  config: "配置",
  properties: "服务器属性",
  archive: "存档",
  tasks: "任务",
};

const TAB_DISABLED_REASON: Record<TabId, string> = {
  overview: "",
  console: "后端当前版本未实现日志/终端流（meta.capabilities.logs=false、console=false）",
  components: "后端能力矩阵 components.list=false；当前版本没有可用的组件接口",
  config: "后端能力矩阵 config/files=false；当前版本不可用",
  properties: "当前后端未提供服务器属性编辑",
  archive: "当前后端未提供存档或存取调度",
  tasks: "当前后端版本未提供实例任务查询",
};

const SECTION_TARGETS = {
  core: "instance-core-title",
  java: "instance-java-title",
  players: "online-players-title",
  logs: "instance-logs-title",
};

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
}) {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [taskForLog, setTaskForLog] = useState<string>();
  const instance = state.data;
  const section = focus?.kind;
  useEffect(() => {
    if (!section || section === "log" || section === "task" || !instance) return;
    const frame = requestAnimationFrame(() => document.getElementById(SECTION_TARGETS[section])?.focus());
    return () => cancelAnimationFrame(frame);
  }, [section, instance?.id]);

  const openSection = useCallback((targetTab: TabId, target: keyof typeof SECTION_TARGETS) => {
    if (section === target && tab === targetTab) {
      requestAnimationFrame(() => document.getElementById(SECTION_TARGETS[target])?.focus());
    } else {
      onTabChange(targetTab, { kind: target });
    }
  }, [section, tab, onTabChange]);

  const capabilityOf = (candidate: TabId): boolean => {
    if (!meta) return false;
    switch (candidate) {
      case "console":
        return meta.capabilities.logs || meta.capabilities.console;
      case "properties":
        return meta.capabilities.serverProperties === true;
      case "config":
        return meta.capabilities.config === true && meta.capabilities.files === true;
      case "archive":
        return Boolean(meta.capabilities.backups || meta.capabilities.actions?.save || meta.capabilities.schedules?.save);
      case "components":
        return meta.capabilities.components?.list === true;
      case "tasks":
        return meta.capabilities.instanceTasks === true;
      default:
        return false;
    }
  };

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

  return (
    <section className="page instance-workspace" aria-labelledby="instance-title">
      <nav className="breadcrumbs" aria-label="面包屑">
        <button type="button" className="linkish" onClick={onBack}>
          实例
        </button>
        <IconChevronRight size={12} />
        <span>{instance.name}</span>
      </nav>

      <header className="instance-header">
        <div className="instance-header__main">
          <div className="instance-header__title-row">
            <h1 id="instance-title" className="page__title">
              {instance.name}
            </h1>
            <StatusPill state={instance.state} reason={instance.stateReason} />
          </div>
          <p className="instance-header__facts">
            <span>{coreLabel(instance)}</span>
            <span>Minecraft {instance.mcVersion}</span>
            <span>端口 {instance.port ?? "未分配"}</span>
            {capabilityOf("properties") && tab !== "properties" ? <button className="linkish" type="button" onClick={() => onTabChange("properties")}>修改端口</button> : null}
            <span>更新于 {formatRelative(instance.updatedAtMs)}</span>
          </p>
          <p className="instance-header__id">
            实例 ID：<code>{instance.id}</code>
            <Button variant="ghost" onClick={() => void copy(instance.id, "实例 ID")} title="复制实例 ID">
              复制 ID
            </Button>
          </p>
        </div>
        <div className="instance-header__actions">
          <Button onClick={reload} variant="ghost" title="重新读取详情（不会重启实例）">
            <IconRefresh size={14} /> 刷新
          </Button>
          {meta?.canCloneInstance && <CloneInstance key={instance.id} api={api} instance={instance} />}
          <InstanceActions
            {...{ onOpenCore: () => openSection("overview", "core") }}
            api={api}
            instance={instance}
            meta={meta}
            onChanged={reload}
            onNotify={onNotify}
            onOpenBinding={() => setBindingOpen(true)}
            onOpenDelete={() => setDeleteOpen(true)}
          />
        </div>
      </header>

      <Tabs items={tabItems} activeId={tab} onChange={(next) => onTabChange(next as TabId)} />

      {tab === "overview" ? (
        <div id="panel-overview" role="tabpanel" aria-labelledby="tab-overview" className="tab-panel">
          {nativeMenu ? null : <nav className="instance-section-links" aria-label="实例概览快捷入口">
            {capabilityOf("console") ? <Button variant="ghost" onClick={() => openSection("console", "players")}>查看玩家</Button> : null}
            {meta?.capabilities.logs ? <Button variant="ghost" onClick={() => openSection("console", "logs")}>查看日志</Button> : null}
            {capabilityOf("tasks") ? <Button variant="ghost" onClick={() => onTabChange("tasks")}>查看任务</Button> : null}
            <Button variant="ghost" onClick={() => openSection("overview", "core")}>核心安装</Button>
            {meta?.capabilities.javaBinding ? <Button variant="ghost" onClick={() => openSection("overview", "java")}>Java 绑定</Button> : null}
          </nav>}
          <h2 className="section-title">状态与来源</h2>
          <dl className="facts-grid">
            <Fact label="状态说明" value={instance.stateReason ?? "—"} />
            <Fact label="核心" value={coreLabel(instance)} />
            <Fact label="游戏版本" value={instance.mcVersion} />
            <Fact label="端口" value={String(instance.port)} />
            <Fact label="玩家数" value={instance.players ? `${instance.players.online} / ${instance.players.max}` : "暂无数据"} />
          </dl>

          <h2 className="section-title">真实指标</h2>
          <p className="section-hint">
            TPS/MSPT 只在服务端真实提供时显示；CPU/RSS/磁盘由后端采样，未提供时显示「暂无数据」，本界面不会估算。
          </p>
          <div className="metrics-grid">
            <MetricValue
              label="CPU"
              metric={{ value: instance.metrics.cpuPercent ?? null, unit: "%", reason: instance.metrics.cpuPercent == null ? "no-source" : null, source: instance.metrics.source ?? null }}
            />
            <MetricValue
              label="内存 RSS"
              metric={{
                value: instance.metrics.rssBytes == null ? null : Math.round(instance.metrics.rssBytes / (1024 * 1024)),
                unit: "MiB",
                reason: instance.metrics.rssBytes == null ? "no-source" : null,
                source: instance.metrics.source ?? null,
              }}
            />
            <MetricValue
              label="磁盘"
              metric={{
                value: instance.metrics.diskBytes == null ? null : Math.round(instance.metrics.diskBytes / (1024 * 1024)),
                unit: "MiB",
                reason: instance.metrics.diskBytes == null ? "no-source" : null,
                source: instance.metrics.source ?? null,
              }}
            />
            <MetricValue
              label="TPS"
              metric={{ value: instance.metrics.tps, unit: "", reason: instance.metrics.tpsReason, digits: 1, source: instance.metrics.source ?? null }}
            />
            <MetricValue
              label="MSPT"
              metric={{ value: instance.metrics.mspt, unit: "ms", reason: instance.metrics.msptReason, digits: 1, source: instance.metrics.source ?? null }}
            />
          </div>

          <h2 className="section-title">采样指标</h2>
          <MetricsPanel api={api} instance={instance} />

          {meta?.capabilities.instanceMemory ? (
            <InstanceMemoryPanel key={instance.id} api={api} instance={instance} />
          ) : null}

          <h2 id={SECTION_TARGETS.core} tabIndex={-1} className="section-title">核心安装（R5）</h2>
          <CorePanel api={api} meta={meta} instance={instance} onNotify={onNotify} />

          <h2 id={SECTION_TARGETS.java} tabIndex={-1} className="section-title">Java 绑定（R10）</h2>
          <JavaBindingPanel
            meta={meta}
            instance={instance}
            onOpenDialog={() => setBindingOpen(true)}
            onNotify={onNotify}
          />
          <h2 className="section-title">启动环境</h2>
          {instance.effectiveLaunchPlan ? (
            <dl className="facts-grid">
              <Fact label="解析时间" value={formatRelative(instance.effectiveLaunchPlan.resolvedAtMs)} />
              <Fact label="argv hash" value={instance.effectiveLaunchPlan.argvHash} />
              <Fact label="工作目录" value={instance.effectiveLaunchPlan.cwd} />
              <Fact label="环境策略" value={instance.effectiveLaunchPlan.envPolicy} />
              <Fact label="临时目录" value={instance.effectiveLaunchPlan.tmpDir} />
              <Fact label="崩溃转储" value={instance.effectiveLaunchPlan.crashDumpPath} />
            </dl>
          ) : (
            <p className="section-hint">后端尚未提供解析后的启动计划（effectiveLaunchPlan=null）；这里不显示猜测值。</p>
          )}

          <h2 className="section-title">隔离信息（R11）</h2>
          <dl className="facts-grid">
            <Fact label="数据根目录" value={instance.isolation.rootDir} mono />
            <Fact label="PID" value={instance.isolation.pid == null ? "未运行" : String(instance.isolation.pid)} />
            <Fact label="启动时间" value={formatRelative(instance.isolation.startedAtMs)} />
          </dl>
          <TrustBoundaryNote trustBoundary={instance.isolation.trustBoundary} note={instance.isolation.note ?? null} />

          <h2 className="section-title">迁移候选（R11）</h2>
          <MigrationPanel api={api} meta={meta} instance={instance}
            onPublished={() => { reload(); onNotify("核心迁移已发布"); }}
            onRolledBack={() => { reload(); onNotify("旧核心与存档已恢复"); }} />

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
                    {label}：{enabled ? "已实现" : "未实现"}
                  </li>
                ))
              : <li className="chip chip--off">能力矩阵加载中</li>}
          </ul>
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
          <ArchivePanel key={instance.id} api={api} meta={meta} instance={instance} onNotify={onNotify} />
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
            onOpenTask={id => onTabChange("tasks", id ? { kind: "task", id } : undefined)}
            onOpenLogs={!nativeMenu && meta?.capabilities.logs && focus?.kind === "task" ? () => {
              setTaskForLog(focus.id);
              onTabChange("console", { kind: "logs" });
            } : undefined} />
        </div>
      )}
      <DeleteInstanceDialog open={deleteOpen} api={api} instance={instance}
        onClose={() => setDeleteOpen(false)}
        onDeleted={result => onDeleted(result.purged ? "实例与数据已永久删除。" : "实例已删除，数据保留在归档回收目录。")} />
      <BindingDialog open={bindingOpen} api={api} instanceId={instance.id} onClose={() => setBindingOpen(false)}
        onSaved={message => { onNotify(message); reload(); }} />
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
  meta,
  instance,
  onOpenDialog,
  onNotify,
}: {
  meta: Meta | null;
  instance: InstanceDetail;
  onOpenDialog: () => void;
  onNotify: (message: string) => void;
}) {
  const { javaBinding, javaBindingRunning } = instance;
  const capability = meta?.capabilities.javaBinding ?? false;

  async function copyPath(path: string) {
    try {
      await navigator.clipboard.writeText(path);
      onNotify("已复制 Java 绝对路径");
    } catch {
      onNotify("复制失败：当前环境不允许访问剪贴板");
    }
  }

  if (!javaBinding && !javaBindingRunning) {
    return (
      <div className="binding-grid">
        <div className="binding-card binding-card--empty">
          <p className="binding-card__title">下次启动</p>
          <p className="binding-card__value">尚未绑定 Java 运行时</p>
          <p className="binding-card__hint">实例尚未绑定 Java 运行时（javaBinding=null）。界面不显示假路径或假版本；绑定只影响下一次启动。</p>
        </div>
        <div className="binding-card binding-card--empty">
          <p className="binding-card__title">运行中</p>
          <p className="binding-card__value">未运行（javaBindingRunning=null）</p>
          <p className="binding-card__hint">运行中实例的 Java 版本是固定的；切换绑定只影响下一次启动。</p>
        </div>
        <div className="binding-grid__actions">
          <Button
            variant="secondary"
            onClick={onOpenDialog}
            disabled={!capability}
            disabledReason={meta ? "后端能力矩阵 javaBinding=false；不能切换绑定" : "能力矩阵未加载"}
          >
            更改 Java 绑定
          </Button>
          <span className="field-hint">需要先在资源库导入/安装 Java 运行时；不会自动扫描或修改系统 Java。</span>
        </div>
        {!capability ? (
          <p className="section-hint binding-grid__note">能力矩阵 javaBinding={String(capability)}：当前后端未提供绑定接口。</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="binding-grid">
      <BindingCard title="下次启动" binding={javaBinding} onCopyPath={copyPath} />
      <BindingCard title="运行中实际" binding={javaBindingRunning} onCopyPath={copyPath} emptyText="未运行（没有运行中 JVM）" />
      {javaBinding && javaBindingRunning && javaBinding.runtimeId !== javaBindingRunning.runtimeId ? (
        <p className="binding-grid__note binding-grid__note--warning" role="status">
          运行中与下次启动不一致：运行中实例的 Java 版本固定，切换只影响下一次启动。
        </p>
      ) : null}
      <div className="binding-grid__actions">
        <Button variant="secondary" onClick={onOpenDialog} disabled={!capability} disabledReason={meta ? "后端能力矩阵 javaBinding=false；不能切换绑定" : "能力矩阵未加载"}>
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
