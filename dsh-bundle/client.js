window.__ModuleLoader__.load({
  id: '@mc/dsh-panel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'mcTools';
    const ROUTE = '/api/mc-tools';
    // Common local console fallback: only a loopback URL is ever rendered. If meta is
    // unavailable (no token / backend down) this still gives the user a clear way out.
    const DEFAULT_CONSOLE_URL = 'http://127.0.0.1:31000/app';

    const zh = {
      panel: 'MC 服务器',
      title: 'Minecraft 服务器',
      refresh: '刷新',
      loading: '正在加载实例…',
      empty: '还没有实例。请在 Web 控制台或桌面端创建后再回来。',
      error: '加载失败',
      start: '启动',
      stop: '停止',
      trust: '逻辑/进程/数据隔离，不等于恶意 JAR 的 OS 级沙箱。',
      javaNote: 'Java 绑定只影响下一次启动；当前运行中的版本不会改变。',
      tokenMissing: '尚未配置后端 token：请在本机控制台签发只读 token，并经 DSH 设置/凭据写入 mc-tools/backend-token（不会写入配置文件）。',
      readOnly: '只读视图；操作需后端 operate 权限。',
      startLocked: '本面板不启动',
      startPanelNote: 'DSH 面板不代签 EULA、不发送 trustJar；启动需在本机控制台按实例完成 JAR 信任与 EULA。',
      startAgentNote: '若该实例已在本机控制台完成 JAR 信任与 EULA，Agent 工具可显式传 trustJar 触发启动；后端仍会校验，不会代签。',
      openConsole: '打开本机控制台（默认 loopback 31000；端口不同请改地址）',
      notRunning: '实例未运行，停止不可用',
      actionFailed: '操作失败',
      metaUnavailable: '后端能力信息不可用（未配置 token 或后端不可达）',
      backendVersion: '后端版本',
    };
    const en = {
      panel: 'MC servers',
      title: 'Minecraft servers',
      refresh: 'Refresh',
      loading: 'Loading instances…',
      empty: 'No instances yet. Create one in the Web console or desktop app first.',
      error: 'Failed to load',
      start: 'Start',
      stop: 'Stop',
      trust: 'Logical/process/data isolation only — not an OS sandbox against malicious JARs.',
      javaNote: 'The Java binding applies to the next launch only; a running instance keeps its version.',
      tokenMissing: 'Backend token is not configured. Mint a read-only token in the local console and store it via DSH settings as mc-tools/backend-token; it is never written to configuration.',
      readOnly: 'Read-only view; actions require the backend operate scope.',
      startLocked: 'Start from this panel is disabled',
      startPanelNote: 'The DSH panel never signs EULA or sends trustJar. Start requires the local Web console to record JAR trust and EULA consent per instance.',
      startAgentNote: 'If this instance already has JAR trust and EULA consent recorded in the local console, the agent tool may start it with an explicit trustJar; the backend still validates and never signs EULA.',
      openConsole: 'Open local console (default loopback 31000; adjust if the port differs)',
      notRunning: 'Instance is not running; stop is unavailable',
      actionFailed: 'Action failed',
      metaUnavailable: 'Backend capabilities unavailable (token not configured or backend unreachable)',
      backendVersion: 'Backend version',
    };

    function McIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': true, focusable: 'false',
      }, [
        h('rect', { key: 'a', x: 7, y: 6, width: 22, height: 6, rx: 2, fill: 'currentColor', opacity: 0.9 }),
        h('rect', { key: 'b', x: 7, y: 15, width: 22, height: 6, rx: 2, fill: 'currentColor', opacity: 0.65 }),
        h('rect', { key: 'c', x: 7, y: 24, width: 22, height: 6, rx: 2, fill: 'currentColor', opacity: 0.4 }),
        h('circle', { key: 'd', cx: 11, cy: 9, r: 1.4, fill: 'var(--dsw-alias-bg-base, #fff)' }),
      ]);
    }

    function coreLabel(core) {
      if (typeof core === 'string') return core;
      if (core === null || typeof core !== 'object') return '';
      return [core.type, core.version].filter((part) => typeof part === 'string' && part.length > 0).join(' ');
    }

    function Panel({ t }) {
      const tr = (key) => (typeof t === 'function' ? t(key) : key);
      const [tick, setTick] = React.useState(0);
      const [state, setState] = React.useState({ status: 'loading' });
      const [meta, setMeta] = React.useState(null);
      const [actionError, setActionError] = React.useState(null);

      React.useEffect(() => {
        let alive = true;
        fetch(`${ROUTE}/meta`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(async (response) => {
            const body = await response.json().catch(() => null);
            if (!response.ok) return { error: body?.error ?? { code: `HTTP_${response.status}`, message: tr('metaUnavailable') } };
            return body;
          })
          .then((data) => { if (alive) setMeta(data); })
          .catch(() => { if (alive) setMeta({ error: { code: 'META_UNREACHABLE', message: tr('metaUnavailable') } }); });
        return () => { alive = false; };
      }, [tick]);

      React.useEffect(() => {
        let alive = true;
        setState({ status: 'loading' });
        fetch(`${ROUTE}/instances`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(async (response) => {
            if (!response.ok) {
              const body = await response.json().catch(() => ({}));
              const error = new Error(body?.error?.message || `HTTP ${response.status}`);
              error.code = body?.error?.code ?? `HTTP_${response.status}`;
              throw error;
            }
            return response.json();
          })
          .then((data) => {
            if (!alive) return;
            const items = Array.isArray(data) ? data : (Array.isArray(data?.items) ? data.items : []);
            setState({ status: 'ready', items });
          })
          .catch((error) => {
            if (alive) setState({ status: 'error', code: error?.code ?? null, message: String(error?.message ?? error) });
          });
        return () => { alive = false; };
      }, [tick]);

      const act = async (instanceId, action) => {
        setActionError(null);
        try {
          const response = await fetch(`${ROUTE}/actions`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ instanceId, action }),
          });
          if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            const error = new Error(body?.error?.message || `HTTP ${response.status}`);
            error.code = body?.error?.code ?? `HTTP_${response.status}`;
            throw error;
          }
          setTick((value) => value + 1);
        } catch (error) {
          // Keep the current list and show a code-specific action error instead of blanking the panel.
          setActionError(`${error?.code ? `${error.code}: ` : ''}${String(error?.message ?? error)}`);
        }
      };

      const backendVersion = typeof meta?.backend?.version === 'string' ? meta.backend.version : null;
      const metaError = meta?.error ?? null;
      const metaConsole = meta?.console?.loopback === true && typeof meta?.console?.url === 'string'
        && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/app$/.test(meta.console.url) ? meta.console.url : null;
      const consoleUrl = metaConsole ?? DEFAULT_CONSOLE_URL;
      const backendNote = backendVersion !== null
        ? `${tr('backendVersion')}: ${backendVersion}`
        : metaError?.code === 'NO_BACKEND_TOKEN'
          ? tr('tokenMissing')
          : metaError
            ? `${metaError.code ?? 'META'}: ${metaError.message ?? tr('metaUnavailable')}`
            : tr('metaUnavailable');
      const header = h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } }, [
        h('strong', { key: 'title', style: { fontSize: 14 } }, tr('title')),
        h('button', {
          key: 'refresh', type: 'button', onClick: () => setTick((value) => value + 1),
          style: { marginLeft: 'auto', font: 'inherit', padding: '2px 10px', borderRadius: 6, border: '1px solid currentColor', background: 'transparent', color: 'inherit', cursor: 'pointer' },
        }, tr('refresh')),
      ]);

      let body;
      if (state.status === 'loading') body = h('p', { style: { opacity: 0.7 } }, tr('loading'));
      else if (state.status === 'error') body = h('div', { style: { color: 'var(--dsw-alias-text-danger, #c0392b)' } }, [
        h('p', { key: 'e' }, `${tr('error')}${state.code ? ` (${state.code})` : ''}: ${state.message}`),
      ]);
      else if (state.items.length === 0) body = h('p', { style: { opacity: 0.7 } }, tr('empty'));
      else body = h('ul', { style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 } },
        state.items.map((item) => {
          const running = item.state === 'running';
          const core = coreLabel(item.core);
          return h('li', {
            key: String(item.id),
            style: { border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.35))', borderRadius: 8, padding: '8px 10px', display: 'flex', alignItems: 'center', gap: 10 },
          }, [
            h('span', { key: 'name', style: { fontWeight: 600 } }, String(item.name ?? item.id)),
            h('span', { key: 'state', style: { opacity: 0.75, fontSize: 12 } }, String(item.state ?? 'unknown')),
            h('span', { key: 'core', style: { opacity: 0.6, fontSize: 12 } }, `${core} ${item.mcVersion ?? ''}`.trim()),
            h('span', { key: 'spacer', style: { flex: 1 } }),
            h('button', {
              key: 'start', type: 'button', disabled: true, 'aria-disabled': 'true',
              title: `${tr('startPanelNote')} ${tr('startAgentNote')}`,
              style: { ...buttonStyle, opacity: 0.45, cursor: 'not-allowed' },
            }, tr('start')),
            h('button', {
              key: 'stop', type: 'button', disabled: !running, 'aria-disabled': String(!running),
              title: running ? tr('stop') : tr('notRunning'),
              onClick: running ? () => act(item.id, 'stop') : undefined,
              style: { ...buttonStyle, opacity: running ? 1 : 0.45, cursor: running ? 'pointer' : 'not-allowed' },
            }, tr('stop')),
          ]);
        }));

      const startNotice = h('div', { style: { fontSize: 12, opacity: 0.8, border: '1px dashed currentColor', borderRadius: 6, padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: 4 } }, [
        h('div', { key: 'backend' }, backendNote),
        h('div', { key: 'hint' }, `${tr('startLocked')}：${tr('startPanelNote')}`),
        h('div', { key: 'agent' }, tr('startAgentNote')),
        h('a', { key: 'console', href: consoleUrl, target: '_blank', rel: 'noopener noreferrer', style: { color: 'inherit' } }, tr('openConsole')),
      ]);

      return h('div', { style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 12, color: 'inherit', font: 'inherit' } }, [
        header,
        startNotice,
        actionError ? h('div', { key: 'actionError', style: { color: 'var(--dsw-alias-text-danger, #c0392b)', fontSize: 12 } }, `${tr('actionFailed')} — ${actionError}`) : null,
        body,
        h('p', { key: 'trust', style: { margin: 0, fontSize: 12, opacity: 0.6 } }, tr('trust')),
        h('p', { key: 'java', style: { margin: 0, fontSize: 12, opacity: 0.6 } }, tr('javaNote')),
      ]);
    }

    const buttonStyle = {
      font: 'inherit', fontSize: 12, padding: '2px 8px', borderRadius: 6,
      border: '1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.35))',
      background: 'transparent', color: 'inherit', cursor: 'pointer',
    };

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'mc-tools: dictionaries');
        const t = ctx.locale.bind(NS);
        ctx.slots.inject('main', function* () {
          yield ctx.slots.register({
            name: 'main',
            key: 'mc-tools',
            locale: NS,
            inject: () => ({ t }),
          }, Panel);
        });
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'mc-tools',
          order: 20,
          label: () => t('panel'),
          locale: NS,
        }, McIcon));
      },
    };
  },
});
