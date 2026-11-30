// 应用外壳与认证门禁：
//  - 未认证/429/后端不可达时只显示认证或连接入口，绝不渲染「0 实例/0 运行中」这种把失败当 0 的界面；
//  - 未认证不发起实例轮询、不建立 SSE、不允许新建实例（meta 成功后才挂载业务 Shell）；
//  - 令牌只在内存中；可由本页输入（独立浏览器 /app）或由桌面壳/联调代理在请求层注入。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ApiClient, coreLabel } from "../api/client";
import { describeApiError } from "../api/errors";
import type { HealthResponse, InstanceDetail, InstanceSummary, Meta } from "../api/types";
import { useAsync, useLiveEvents } from "./hooks";
import { navigate, useRoute } from "./router";
import type { InstanceFocus, TabId } from "./router";
import { useTheme } from "./theme";
import type { ThemeChoice } from "./theme";
import { CreateInstanceDialog } from "../features/instances/CreateInstanceDialog";
import { InstancesPage } from "../features/instances/InstancesPage";
import { InstancePage } from "../features/instances/InstancePage";
import { LibraryPage } from "../features/library/LibraryPage";
import { LIBRARY_TITLES } from "../features/library/library-sections";
import { MarketplacePage } from "../features/marketplace/MarketplacePage";
import { AiTranslationPanel, type AiFileReceipt } from "../features/ai/AiTranslationPanel";
import { SettingsPage } from "../features/settings/SettingsPage";
import { CommandPalette } from "../features/settings/CommandPalette";
import { TokenGate, isRateLimited, isUnauthorized } from "../features/auth/TokenGate";
import { Button, Toast, type Tone } from "../components/primitives";
import { IconCube, IconGear, IconPlus, IconRefresh, IconSearch, IconTerminal } from "../components/icons";
import type { SseEventPayload } from "../api/types";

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
  const [authDialog, setAuthDialog] = useState(false);
  const [sessionError, setSessionError] = useState<unknown>(null);

  const api = useMemo(() => new ApiClient({ tokenProvider: () => tokenRef.current }), []);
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
    return <TokenGate error={sessionError ?? metaState.error} onSubmit={submitToken} pairSession={(code, clientName) => api.pairSession(code, clientName)} />;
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
    <AppShell
      api={api}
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
  );
}

function BootScreen({ health }: { health: HealthResponse | null }) {
  return (
    <div className="gate-screen" role="status" aria-live="polite">
      <div className="gate-card">
        <div className="gate-card__brand">
          <span className="brand-mark" aria-hidden="true">
            <IconCube size={18} />
          </span>
          <span>MC-001 控制台</span>
        </div>
        <p className="gate-card__title">正在连接本机后端…</p>
        <p className="gate-card__hint">
          {health?.app === "mc001-backend"
            ? `后端 ${health.app} v${health.version ?? "?"} 已可达，正在获取能力矩阵与会话状态。`
            : "正在确认后端身份（/health）；连接前不显示实例统计，避免把失败当 0。"}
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
          <span className="brand-mark" aria-hidden="true">
            <IconCube size={18} />
          </span>
          <span>MC-001 控制台</span>
        </div>
        <p className="gate-card__title">无法连接后端</p>
        <p className="gate-card__hint">
          {health?.app === "mc001-backend"
            ? `后端 ${health.app} 可达，但读取 /api/v1/meta 失败。`
            : "尚未确认后端身份；请确认守护进程已启动并监听 loopback。"}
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
        <p className="gate-card__hint">未连接期间不会轮询实例、不会建立事件流，也不会显示任何「0 个实例」之类的统计。</p>
      </div>
    </div>
  );
}

function AppShell({
  api,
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
  api: ApiClient;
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
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [aiReceipt, setAiReceipt] = useState<AiFileReceipt | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createPrompt, setCreatePrompt] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: Tone } | null>(null);
  const [eventTick, setEventTick] = useState(0);

  const [instancesState, instancesReload] = useAsync(() => api.listInstances(), []);
  const route = useRoute();

  useEffect(() => {
    if (isUnauthorized(instancesState.error)) onAuthExpired(instancesState.error);
  }, [instancesState.error, onAuthExpired]);

  const notify = useCallback((message: string, tone: Tone = "info") => {
    setToast({ message, tone });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const refreshTimer = useRef<number | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== null) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = null;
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

  const events = useLiveEvents({
    enabled: meta.capabilities.events.sse,
    token,
    onEvent: (payload: SseEventPayload) => {
      if (typeof payload.topic === "string" && payload.topic.startsWith("instance")) scheduleRefresh();
    },
    onStreamReset: () => {
      notify("事件缓冲已重置，正在重新加载数据", "warning");
      instancesReload();
      setEventTick((value) => value + 1);
    },
  });

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const modifier = event.metaKey || event.ctrlKey;
      if (modifier && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const instanceItems: InstanceSummary[] = instancesState.data?.items ?? [];
  const loaded = instancesState.status === "success";
  const activeItems = instanceItems.filter((item) => item.state !== "stopped" && item.state !== "crashed");
  const crashedItems = instanceItems.filter((item) => item.state === "crashed");
  const stoppedItems = instanceItems.filter((item) => item.state === "stopped");
  const currentInstanceId = route.kind === "instance" ? route.id : null;

  return (
    <div className="shell">
      <header className="titlebar">
        <div className="titlebar__brand">
          <span className="brand-mark" aria-hidden="true">
            <IconCube size={18} />
          </span>
          <span className="brand-name">MC-001 控制台</span>
        </div>
        <div className="titlebar__center">
          <button type="button" className="search-trigger" onClick={() => setPaletteOpen(true)}>
            <IconSearch size={14} />
            <span>搜索实例、页面</span>
            <kbd>⌘K</kbd>
          </button>
        </div>
        <div className="titlebar__actions">
          <Button
            variant="primary"
            onClick={() => setCreateOpen(true)}
            disabled={!meta.capabilities.instances.create || !loaded}
            disabledReason={!loaded ? "实例列表尚未加载成功，不能新建" : "后端能力矩阵不支持创建实例"}
          >
            <IconPlus size={14} /> 新建实例
          </Button>
        </div>
      </header>

      <div className="body">
        <nav className="mobile-nav" aria-label="主导航">
          <button type="button" className="mobile-nav__item" onClick={() => navigate({ kind: "instances" })}>实例</button>
          <button type="button" className="mobile-nav__item" aria-current={route.kind === "library" ? "page" : undefined}
            onClick={() => navigate({ kind: "library", section: "runtimes" })}>资源库</button>
          {meta.capabilities.marketplace ? <button type="button" className="mobile-nav__item" aria-current={route.kind === "marketplace" ? "page" : undefined}
            onClick={() => navigate({ kind: "marketplace" })}>资源市场</button> : null}
          <button type="button" className="mobile-nav__item" onClick={() => navigate({ kind: "settings" })}>设置</button>
        </nav>
        <aside className="sidebar" aria-label="侧栏">
          <nav className="sidebar__section" aria-label="实例">
            <div className="sidebar__heading">
              <span>实例</span>
              <span className="sidebar__count">{loaded ? instanceItems.length : "—"}</span>
            </div>
            {activeItems.length > 0 ? (
              <>
                <p className="sidebar__group">运行中</p>
                {activeItems.map((instance) => (
                  <InstanceNavItem key={instance.id} instance={instance} active={instance.id === currentInstanceId} />
                ))}
              </>
            ) : null}
            {crashedItems.length > 0 ? (
              <>
                <p className="sidebar__group sidebar__group--danger">异常</p>
                {crashedItems.map((instance) => (
                  <InstanceNavItem key={instance.id} instance={instance} active={instance.id === currentInstanceId} />
                ))}
              </>
            ) : null}
            {stoppedItems.length > 0 ? (
              <>
                <p className="sidebar__group">已停止</p>
                {stoppedItems.map((instance) => (
                  <InstanceNavItem key={instance.id} instance={instance} active={instance.id === currentInstanceId} />
                ))}
              </>
            ) : null}
            {instancesState.status === "error" ? (
              <div className="sidebar__note" role="alert">
                <p>实例列表未获取（不是 0 个实例）。</p>
                <p>{describeApiError(instancesState.error).title}</p>
                <Button variant="ghost" onClick={instancesReload}>
                  <IconRefresh size={12} /> 重试
                </Button>
              </div>
            ) : null}
            {loaded && instanceItems.length === 0 ? <p className="sidebar__note">还没有实例。点右上角「新建实例」。</p> : null}
          </nav>

          <nav className="sidebar__section" aria-label="资源库">
            <div className="sidebar__heading">
              <span>资源库</span>
            </div>
            <SidebarLink label={LIBRARY_TITLES.runtimes} active={route.kind === "library" && route.section === "runtimes"} onClick={() => navigate({ kind: "library", section: "runtimes" })} />
            <SidebarLink label={LIBRARY_TITLES.cores} active={route.kind === "library" && route.section === "cores"} onClick={() => navigate({ kind: "library", section: "cores" })} />
            {meta.capabilities.marketplace ? <SidebarLink label="资源市场" active={route.kind === "marketplace"}
              onClick={() => navigate({ kind: "marketplace" })} icon={<IconSearch size={14} />} /> : null}
            <SidebarLink label={LIBRARY_TITLES.imports} active={route.kind === "library" && route.section === "imports"} onClick={() => navigate({ kind: "library", section: "imports" })} />
          </nav>

          <nav className="sidebar__section" aria-label="来源与条款">
            <div className="sidebar__heading"><span>来源与条款</span></div>
            <SidebarLink label={LIBRARY_TITLES.sources} active={route.kind === "library" && route.section === "sources"} onClick={() => navigate({ kind: "library", section: "sources" })} />
            <SidebarLink label={LIBRARY_TITLES.licenses} active={route.kind === "library" && route.section === "licenses"} onClick={() => navigate({ kind: "library", section: "licenses" })} />
            {(meta.capabilities.ai?.overlay === true || meta.capabilities.ai?.rollbackFile === true || (meta.capabilities.ai?.planFile === true && meta.capabilities.ai?.applyFile === true)) ? (
              <SidebarLink label="汉化（AI）" active={route.kind === "ai"} onClick={() => navigate({ kind: "ai" })} />
            ) : null}
          </nav>

          <div className="sidebar__footer">
            <SidebarLink label="设置" active={route.kind === "settings"} onClick={() => navigate({ kind: "settings" })} icon={<IconGear size={14} />} />
          </div>
        </aside>

        <main className="main" id="main-content">
          {route.kind === "instances" ? (
            <InstancesPage
              meta={meta}
              instances={instancesState}
              reload={instancesReload}
              onCreate={() => setCreateOpen(true)}
              onCreatePrompt={createPrompt}
              onOpen={(id) => navigate({ kind: "instance", id, tab: "overview" })}
            />
          ) : null}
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
              onDeleted={(message) => {
                notify(message, "warning");
                instancesReload();
                navigate({ kind: "instances" });
              }}
            />
          ) : null}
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
              api={api}
              meta={meta}
              themeChoice={themeChoice}
              onThemeChange={onThemeChange}
              onAiSettingsChanged={onAiSettingsChanged}
              auth={{ hasToken: Boolean(token) || api.hasToken, onOpenToken, onClearToken }}
            />
          ) : null}
        </main>
      </div>

      <footer className="statusbar">
        <span className="statusbar__item" title="后端身份（/health.app）">
          <IconTerminal size={12} /> {health?.app ?? "后端"} {meta.version ? `v${meta.version}` : ""}
        </span>
        <span className={`statusbar__item conn conn--${events.status}`} title={events.error ?? undefined}>
          {CONNECTION_LABEL[events.status] ?? events.status}
          {events.status === "reconnecting" ? `（第 ${events.attempt} 次）` : ""}
        </span>
        <span className="statusbar__item">事件 seq {events.lastSeq ?? "—"}</span>
        <span className="statusbar__item">日志丢弃 —</span>
        <span className="statusbar__spacer" />
        <button
          type="button"
          className="statusbar__button"
          onClick={() => onThemeChange(themeChoice === "system" ? "light" : themeChoice === "light" ? "dark" : "system")}
          title="切换主题（跟随系统 → 亮 → 暗）"
        >
          主题：{themeChoice === "system" ? "跟随系统" : themeChoice === "light" ? "亮色" : "暗色"}
        </button>
      </footer>

      <CommandPalette open={paletteOpen} instances={instanceItems} onClose={() => setPaletteOpen(false)} onNavigate={(next) => navigate(next)} />
      <CreateInstanceDialog
        open={createOpen}
        api={api}
        onClose={() => setCreateOpen(false)}
        onCreated={(instance) => {
          setCreateOpen(false);
          setCreatePrompt(`已创建实例「${instance.name}」。当前能力：创建/列表/详情/事件流、日志/终端、启停（需 EULA 同意与 Java 绑定）；配置/存档等仍未实现。`);
          instancesReload();
          navigate({ kind: "instance", id: instance.id, tab: "overview" });
        }}
      />
      {toast ? <Toast message={toast.message} tone={toast.tone} onClose={() => setToast(null)} /> : null}
    </div>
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
}) {
  const [state, reload] = useAsync<InstanceDetail>(() => api.getInstance(id).then((response) => response.instance), [id, eventTick]);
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
    />
  );
}

function InstanceNavItem({ instance, active }: { instance: InstanceSummary; active: boolean }) {
  return (
    <button
      type="button"
      className={active ? "side-item side-item--active" : "side-item"}
      onClick={() => navigate({ kind: "instance", id: instance.id, tab: "overview" })}
      title={`${instance.name} · ${instance.state} · 端口 ${instance.port}`}
    >
      <span className={`side-item__dot side-item__dot--${instance.state}`} aria-hidden="true" />
      <span className="side-item__label">{instance.name}</span>
      <span className="side-item__meta">
        {coreLabel(instance)} · {instance.port}
      </span>
    </button>
  );
}

function SidebarLink({
  label,
  active,
  onClick,
  icon,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  icon?: ReactNode;
}) {
  return (
    <button type="button" className={active ? "side-link side-link--active" : "side-link"} onClick={onClick} aria-label={label} aria-current={active ? "page" : undefined}>
      {icon ?? <span className="side-link__bullet" aria-hidden="true" />}
      <span>{label}</span>
    </button>
  );
}
