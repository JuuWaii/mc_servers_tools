// 应用外壳与认证门禁：
//  - 未认证/429/后端不可达时只显示认证或连接入口，绝不渲染「0 实例/0 运行中」这种把失败当 0 的界面；
//  - 未认证不发起实例轮询、不建立 SSE、不允许新建实例（meta 成功后才挂载业务 Shell）；
//  - 令牌只在内存中；可由本页输入（独立浏览器 /app）或由桌面壳/联调代理在请求层注入。
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { InstallSession } from "../features/useInstallTask";
import { ConfigSession, useConfigSession } from "../features/config/drafts";
import { createDownloadFeed, DownloadButton } from "./DownloadButton";
import { ConsoleNavigation, useRecentInstances } from "./ConsoleNavigation";
import { ConsoleMark, Harbor } from "../components/WorldArt";
import { Dialog } from "../components/dialog";
import type { ApiClient } from "../api/client";
import { ConsoleClient, type ApiClientOptions } from "../api/console-client";
import { describeApiError, isRateLimited, isUnauthorized } from "../api/errors";
import type { HealthResponse, InstanceDetail, InstanceSummary, Meta } from "../api/types";
import { useAsync, useLiveEvents } from "./hooks";
import { useVisibleRead } from "./useVisibleRead";
import { navigate, useRoute } from "./router";
import type { InstanceFocus, TabId } from "./router";
import { useTheme } from "./theme";
import type { ThemeChoice } from "./theme";
import { CreateInstanceDialog } from "../features/instances/CreateInstanceDialog";
import { InstancesPage, type FleetView } from "../features/instances/InstancesPage";
import { AiTranslationPanel, InstancePage, LibraryPage, MarketplacePage, SettingsPage, TransfersPage, FeatureClient, usePageCode } from "./pages";
import type { AiFileReceipt } from "../features/ai/AiTranslationPanel";
import { CommandPalette } from "../features/settings/CommandPalette";
import { deferredPanel } from "./deferredPanel";
import { Button, Toast, type Tone } from "../components/primitives";
import { IconMenu, IconMonitor, IconMoon, IconPlus, IconRefresh, IconSearch, IconSun } from "../components/icons";
import type { SseEventPayload } from "../api/types";

const TokenGate = deferredPanel(() => import("../features/auth/TokenGate").then(m => m.TokenGate));

const CONNECTION_LABEL: Record<string, string> = {
  idle: "未订阅",
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  closed: "已断开",
};

export function App() {
  const theme = useTheme();
  const tokenRef = useRef<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [authRevision, setAuthRevision] = useState(0);
  const configSession = useConfigSession(authRevision);
  const installSession = useMemo<InstallSession>(() => new Map(), [authRevision]);
  const [authDialog, setAuthDialog] = useState(false);
  const [sessionError, setSessionError] = useState<unknown>(null);

  const options = useMemo(() => ({ tokenProvider: () => tokenRef.current }), []);
  const api = useMemo(() => new ConsoleClient(options), [options]);
  // Bind the meta response to the same authentication revision as the request.
  const [metaState, metaReload] = useAsync(async () => ({ meta: await api.getMeta(), authRevision }), [authRevision]);
  const [healthState] = useAsync<HealthResponse>(() => api.getHealth(), []);

  const submitToken = useCallback(
    (next: string) => {
      tokenRef.current = next;
      setToken(next);
      setAuthRevision(value => value + 1);
      setSessionError(null);
      setAuthDialog(false);
    },
    [],
  );

  const clearToken = useCallback(() => {
    tokenRef.current = null;
    setToken(null);
    setAuthRevision(value => value + 1);
    setSessionError(null);
  }, []);

  // 用户从设置里主动更换令牌（已有可用会话时可取消）
  if (authDialog) {
    return <TokenGate error={sessionError ?? metaState.error} onSubmit={submitToken} onCancel={() => setAuthDialog(false)} pairSession={(code, clientName) => api.pairSession(code, clientName)} />;
  }

  // 会话失效（401/403/429）：显示认证入口，不渲染业务界面
  if (sessionError || (metaState.status === "error" && (isUnauthorized(metaState.error) || isRateLimited(metaState.error)))) {
    const initialLogin = !sessionError && !token && describeApiError(metaState.error).code === "UNAUTHORIZED";
    return <TokenGate error={initialLogin ? null : sessionError ?? metaState.error} onSubmit={submitToken} pairSession={(code, clientName) => api.pairSession(code, clientName)} />;
  }

  // 后端不可达：显示连接入口，不显示任何 0 统计
  if (metaState.status === "error") {
    return (
      <ConnectionGate
        error={metaState.error}
        health={healthState.data}
        onRetry={() => {
          metaReload();
        }}
        onOpenToken={() => setAuthDialog(true)}
        onClearToken={clearToken}
        hasToken={Boolean(token)}
      />
    );
  }

  // 首屏只显示真实连接进度（不含任何假数据/假统计）
  if (metaState.data?.authRevision !== authRevision) {
    return <BootScreen health={healthState.data} />;
  }

  return (
    <InstallSession.Provider key={authRevision} value={installSession}>
      <ConfigSession.Provider value={configSession}>
        <AppShell
          api={api}
          options={options}
          meta={metaState.data.meta}
          token={token}
          themeChoice={theme.choice}
          onThemeChange={theme.setChoice}
          onOpenToken={() => setAuthDialog(true)}
          onAuthExpired={(error) => setSessionError(error)}
          onClearToken={clearToken}
          onAiSettingsChanged={metaReload}
          health={healthState.data}
        />
      </ConfigSession.Provider>
    </InstallSession.Provider>
  );
}

function BootScreen({ health }: { health: HealthResponse | null }) {
  return (
    <div className="gate-screen" role="status" aria-live="polite">
      <div className="gate-card">
        <div className="gate-card__brand">
          <ConsoleMark />
          <span>方屿 <span className="brand-english">BlockIsle</span></span>
        </div>
        <p className="gate-card__title">正在连接服务器管理服务…</p>
        <p className="gate-card__hint">
          {health?.app === "mc001-backend"
            ? "正在确认登录状态…"
            : "正在检查连接…"}
        </p>
      </div>
    </div>
  );
}

function ConnectionGate({
  error,
  health,
  onRetry,
  onOpenToken,
  onClearToken,
  hasToken,
}: {
  error: unknown;
  health: HealthResponse | null;
  onRetry: () => void;
  onOpenToken: () => void;
  onClearToken: () => void;
  hasToken: boolean;
}) {
  const info = describeApiError(error);
  return (
    <div className="gate-screen">
      <div className="gate-card">
        <div className="gate-card__brand">
          <ConsoleMark />
          <span>方屿 <span className="brand-english">BlockIsle</span></span>
        </div>
        <p className="gate-card__title">连接失败</p>
        <p className="gate-card__hint">
          {health?.app === "mc001-backend"
            ? "已连接管理服务，暂时无法读取会话信息。"
            : "请确认管理服务已启动，并检查网络连接。"}
        </p>
        <div className="banner banner--danger" role="alert">
          <p>{info.title}</p>
          <p className="gate-card__code">
            {info.code ? `错误码：${info.code}` : "网络错误"}
            {info.requestId ? ` · 请求 ID：${info.requestId}` : ""}
          </p>
          {info.hint ? <p>{info.hint}</p> : null}
        </div>
        <div className="gate-card__actions">
          <Button variant="primary" onClick={onRetry}>
            <IconRefresh size={14} /> 重试连接
          </Button>
          <Button variant="secondary" onClick={onOpenToken}>
            输入会话令牌
          </Button>
          {hasToken ? (
            <Button variant="ghost" onClick={onClearToken}>
              清除内存中的令牌
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function openInstance(id: string) {
  navigate({ kind: "instance", id, tab: "overview" });
}

function AppShell({
  api,
  options,
  meta,
  token,
  themeChoice,
  onThemeChange,
  onOpenToken,
  onClearToken,
  onAuthExpired,
  onAiSettingsChanged,
  health,
}: {
  api: ConsoleClient;
  options: ApiClientOptions;
  meta: Meta;
  token: string | null;
  themeChoice: ThemeChoice;
  onThemeChange: (choice: ThemeChoice) => void;
  onOpenToken: () => void;
  onClearToken: () => void;
  onAuthExpired: (error: unknown) => void;
  onAiSettingsChanged: () => void;
  health: HealthResponse | null;
}) {
  const configSession = useContext(ConfigSession);
  const [menuOpen, setMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [aiReceipt, setAiReceipt] = useState<AiFileReceipt | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [keptCreation, setKeptCreation] = useState(false);
  const [toast, setToast] = useState<{ message: string; tone: Tone } | null>(null);
  const fleetView = useRef<FleetView | null>(null);
  const events = meta.capabilities.events;
  const supportsReading = events.sse && events.topics === true && events.downloadSummary === true;
  const downloadFeed = useMemo(() => supportsReading ? createDownloadFeed() : null, [supportsReading]);
  // Keep only the ordered IDs when navigating to an individual memory
  // setting. A session change remounts this shell, clearing the selection.
  const [previewIds, setPreviewIds] = useState<string[] | null>(null);
  const [eventTick, setEventTick] = useState(0);

  const [instancesState, instancesReload] = useVisibleRead(async signal => {
    // The shell needs all accessible instances for search and the fleet.
    const limit = 200;
    const page = await api.listInstances({ limit }, signal);
    const seen = new Set<string>();
    while (page.nextCursor) {
      if (seen.has(page.nextCursor)) throw new Error("实例列表分页异常，请刷新重试。");
      seen.add(page.nextCursor);
      const next = await api.listInstances({ limit, cursor: page.nextCursor }, signal);
      page.items.push(...next.items);
      page.nextCursor = next.nextCursor;
    }
    return page;
  }, [api]);
  const route = useRoute();
  usePageCode(route.kind);

  useEffect(() => {
    if (isUnauthorized(instancesState.error)) onAuthExpired(instancesState.error);
  }, [instancesState.error, onAuthExpired]);

  const notify = useCallback((message: string, tone: Tone = "info") => {
    const notice = { message, tone };
    setToast(notice);
    // Allow a new export to dismiss only its own previous result.
    return () => setToast(current => current === notice ? null : current);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(current => current === toast ? null : current), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const refreshTimer = useRef<number | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (document.hidden || refreshTimer.current !== null) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
      if (document.hidden) return;
      instancesReload();
      setEventTick((value) => value + 1);
    }, 350);
  }, [instancesReload]);
  useEffect(
    () => () => {
      if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current);
    },
    [],
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const modifier = event.metaKey || event.ctrlKey;
      if (!event.isComposing && !event.repeat && modifier && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (document.querySelector('[role="dialog"]:not(.palette)')) return;
        setPaletteOpen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const instanceItems: InstanceSummary[] = instancesState.data?.items ?? [];
  const loaded = instancesState.status === "success";
  const recent = useRecentInstances(route, instanceItems);
  const emptyHome = route.kind === "instances" && instancesState.data?.items.length === 0;
  const canCreate = meta.capabilities.instances.create && meta.canPrepareCore !== false && meta.canOperateInstances !== false;
  const navigation = <ConsoleNavigation route={route} meta={meta} recent={recent} close={() => setMenuOpen(false)} />;

  // The optional native idle policy requires both a quiet session and a
  // default list. An unknown session or a retained editor keeps its WebView.
  const idleHome = meta.localSession === true && route.kind === "instances" &&
    !menuOpen && !paletteOpen && !createOpen && !keptCreation && !aiReceipt && !toast &&
    previewIds === null && configSession && ![...configSession.values()].some(workspace => workspace.dirty);

  return (
    <div className="shell" data-idle-home={idleHome ? "ready" : undefined}>
      <header className="titlebar">
        <div className="titlebar__brand">
          <ConsoleMark />
          <span className="brand-name">方屿 <span className="brand-english">BlockIsle</span></span>
        </div>
        <div className="titlebar__center">
          <button className="nav-trigger icon-btn" type="button" aria-label="主导航" aria-expanded={menuOpen} onClick={() => setMenuOpen(true)}>
            <IconMenu size={19} />
          </button>
          <span className="compact-brand" aria-hidden="true">方屿</span>
          <button type="button" className="search-trigger" aria-label="搜索实例、页面" onClick={() => setPaletteOpen(true)}>
            <IconSearch size={16} />
            <span>搜索实例、页面</span>
            <kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
          </button>
        </div>
        <div className="titlebar__actions">
          <DownloadButton feed={downloadFeed} current={route.kind === "transfers"} />
          {emptyHome ? <Button variant="ghost" onClick={instancesReload}><IconRefresh size={15} /> 刷新</Button> :
            <Button variant="primary" onClick={() => setCreateOpen(true)} disabled={!canCreate || !loaded}
              disabledReason={!loaded ? "正在读取实例列表" : "当前会话无法创建实例"}>
              <IconPlus size={15} /> 新建实例
            </Button>}
        </div>
      </header>
      <div className="body">
        <aside className="sidebar" aria-label="侧栏">
          {navigation}
          <Harbor />
        </aside>
        {menuOpen && <Dialog open title="主导航" onClose={() => setMenuOpen(false)}>
          <div className="mobile-navigation">{navigation}</div>
        </Dialog>}
        <main className="main" id="main-content">
          {route.kind === "instances" ? (
            <InstancesPage
              meta={meta}
              api={api}
              instances={instancesState}
              returnView={fleetView}
              preview={{ ids: previewIds, select: setPreviewIds }}
              reload={instancesReload}
              canCreate={canCreate}
              onCreate={() => setCreateOpen(true)}
              onOpen={openInstance}
            />
          ) : null}
          <FeatureClient kind={route.kind} options={options}>{api => <>
            {route.kind === "instance" ? (
              <InstanceRoute
                key={route.id}
                api={api}
                id={route.id}
                tab={route.tab}
                focus={route.focus}
                meta={meta}
                eventTick={eventTick}
                onBack={() => navigate({ kind: "instances" })}
                onTabChange={(tab, focus) => navigate({ kind: "instance", id: route.id, tab, focus })}
                onNotify={(message) => notify(message)}
                onRenamed={instancesReload}
                onDeleted={(message) => {
                  configSession?.delete(route.id);
                  notify(message, "warning");
                  instancesReload();
                  navigate({ kind: "instances" });
                }}
              />
            ) : null}
            {route.kind === "transfers" && <TransfersPage api={api} packReuse={meta.capabilities.packReuse} />}
            {route.kind === "library" ? (
              <LibraryPage section={route.section} downloadInstanceId={route.instanceId} api={api} meta={meta} instances={instancesState} reloadInstances={instancesReload} onNotify={(message) => notify(message)} />
            ) : null}
            {meta.capabilities.marketplace || route.kind === "marketplace" ? (
              <MarketplacePage key={meta.marketplaceRecoveryScope ?? "market"} api={api} active={route.kind === "marketplace"}
                recoveryScope={meta.marketplaceRecoveryScope}
                customTarget={route.kind === "marketplace" ? route.custom : undefined}
                available={meta.capabilities.marketplace === true} instances={instanceItems}
                onInstalled={instancesReload} onOpen={(id, tab) => navigate({ kind: "instance", id, tab })} />
            ) : null}
            {route.kind === "ai" ? (
              <AiTranslationPanel api={api} meta={meta} instances={instanceItems} onNotify={(message) => notify(message)} receipt={aiReceipt} onReceiptChange={setAiReceipt} />
            ) : null}
            {route.kind === "settings" ? (
              <SettingsPage
                instances={instanceItems}
                api={api}
                meta={meta}
                themeChoice={themeChoice}
                onThemeChange={onThemeChange}
                onAiSettingsChanged={onAiSettingsChanged}
                auth={{ hasToken: Boolean(token) || api.hasToken, onOpenToken, onClearToken }}
              />
            ) : null}
          </>}</FeatureClient>
        </main>
      </div>

      <footer className="statusbar">
        <span className="statusbar__item" title={health?.app}>方屿 {meta.version ? `v${meta.version}` : ""}</span>
        <ConnectionStatus enabled={events.sse} topics={events.topics === true} onDownloads={downloadFeed?.receive}
          token={token} scheduleRefresh={scheduleRefresh}
          notifyReset={() => notify("实时状态有更新遗漏，正在同步实例", "warning")} />
        {meta.localSession === true && <span className="statusbar__scope">
          本机会话
        </span>}
        <span className="statusbar__spacer" />
        <button
          type="button"
          className="statusbar__button"
          onClick={() => onThemeChange(themeChoice === "system" ? "light" : themeChoice === "light" ? "dark" : "system")}
          title="切换主题（跟随系统 → 亮 → 暗）"
        >
          {themeChoice === "system" ? <IconMonitor size={14} /> : themeChoice === "light" ? <IconSun size={14} /> : <IconMoon size={14} />}
          主题：{themeChoice === "system" ? "跟随系统" : themeChoice === "light" ? "亮色" : "暗色"}
        </button>
      </footer>

      {paletteOpen && <CommandPalette currentId={route.kind === "instance" ? route.id : undefined} meta={meta} open instances={instanceItems} onClose={() => setPaletteOpen(false)} onNavigate={(next) => navigate(next)} />}
      <CreateInstanceDialog
        managedLoaders={meta?.capabilities.core?.managedLoaders}
        open={createOpen}
        onKeptChange={setKeptCreation}
        api={api}
        onClose={() => setCreateOpen(false)}
        onCreated={(instance) => {
          setCreateOpen(false);
          notify(`已创建「${instance.name}」`);
          instancesReload();
          navigate({ kind: "instance", id: instance.id, tab: "overview", focus: { kind: "prepare" } });
        }}
      />
      {toast ? <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} /> : null}
    </div>
  );
}

// The shell only refreshes on instance events. The terminal has its own
// scoped log stream, including its own replay cursor.
function ConnectionStatus({ enabled, topics, token, scheduleRefresh, notifyReset, onDownloads }: {
  onDownloads?: (reading: unknown) => void;
  enabled: boolean;
  topics: boolean;
  token: string | null;
  scheduleRefresh: () => void;
  notifyReset: () => void;
}) {
  const events = useLiveEvents({
    enabled,
    token,
    url: topics ? "/api/v1/events?topics=instance" + (onDownloads ? ",downloads.summary" : "") : undefined,
    onDownloads,
    onReconnectWithoutCursor: topics ? scheduleRefresh : undefined,
    onEvent: (payload: SseEventPayload) => {
      if (typeof payload.topic === "string" && payload.topic.startsWith("instance")) scheduleRefresh();
    },
    onStreamReset: () => {
      notifyReset();
      scheduleRefresh();
    },
  });
  if (events.error && (events.status === "reconnecting" || events.status === "closed")) {
    return (
      <button type="button" className="statusbar__button conn-retry" onClick={events.retry}
        title={events.error} aria-label="立即重连实例状态">
        <span className="conn-dot" aria-hidden="true" />
        <span>{events.status === "closed" ? "状态已断开" : "状态重连中"}</span>
        <span>立即重连</span>
      </button>
    );
  }
  return (
    <span className={`statusbar__item conn conn--${events.status}`} title={events.error ?? (events.lastSeq != null ? `最近事件 #${events.lastSeq}` : undefined)}>
      <span className="conn-dot" aria-hidden="true" />
      {CONNECTION_LABEL[events.status] ?? events.status}
      {events.status === "reconnecting" ? `（第 ${events.attempt} 次）` : ""}
    </span>
  );
}

function InstanceRoute({
  api,
  id,
  tab,
  focus,
  meta,
  eventTick,
  onBack,
  onTabChange,
  onNotify,
  onDeleted,
  onRenamed,
}: {
  api: ApiClient;
  id: string;
  tab: TabId;
  focus?: InstanceFocus;
  meta: Meta | null;
  eventTick: number;
  onBack: () => void;
  onTabChange: (tab: TabId, focus?: InstanceFocus) => void;
  onNotify: (message: string) => void;
  onDeleted: (message: string) => void;
  onRenamed: () => void;
}) {
  // Follow a late stop exit even if the event stream is disconnected.
  const [state, reload] = useVisibleRead<InstanceDetail>(
    signal => api.getInstance(id, signal).then(response => response.instance), [api, id], {
      interval: state => state.data?.state === "stopping" ? 2000 : undefined,
    });
  const lastEvent = useRef(eventTick);
  useEffect(() => {
    if (lastEvent.current === eventTick) return;
    lastEvent.current = eventTick;
    reload();
  }, [eventTick, reload]);
  return (
    <InstancePage
      api={api}
      tab={tab}
      focus={focus}
      meta={meta}
      state={state}
      reload={reload}
      onBack={onBack}
      onTabChange={onTabChange}
      onNotify={onNotify}
      onDeleted={onDeleted}
      onRenamed={onRenamed}
    />
  );
}
