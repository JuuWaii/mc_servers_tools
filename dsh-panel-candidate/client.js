// Candidate DSH web Client startup contract (inactive; not mounted anywhere).
// Registers a localized sidebar entry and a keyed main panel that read the candidate DTO
// GETs only. No action POST, no token URL, no secret access. Unpaired/expired DTOs are
// marked explicitly instead of rendering a fake empty instance list.
window.__ModuleLoader__.load({
  id: '@mc/dsh-panel-candidate',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const ROUTE = '/api/mc-tools-candidate';
    const NS = 'mc-panel-candidate';

    // Candidate-owned labels. Slot-visible copy is registered through the Client locale
    // service so the sidebar label/panel follow the active language where supported.
    const COPY = {
      zh: {
        label: 'MC 面板', title: 'Minecraft（候选）', readOnly: '只读',
        loading: '正在读取只读 DTO…',
        unpaired: '未配对', unpairedHint: '尚未完成本机配对；未显示实例，也不会执行任何动作。',
        diagUnavailable: '只读诊断不可用', backend: '后端', noInstances: '没有可读实例',
        readOnlyNote: '只读候选 DTO；无操作。',
      },
      en: {
        label: 'MC panel', title: 'Minecraft (candidate)', readOnly: 'read-only',
        loading: 'Loading read-only DTO…',
        unpaired: 'Unpaired', unpairedHint: 'This device is not paired yet; no instances are shown and no action is taken.',
        diagUnavailable: 'Read-only diagnostics unavailable', backend: 'backend', noInstances: 'No readable instances',
        readOnlyNote: 'Read-only candidate DTO; no actions.',
      },
    };

    function safeCode(value) {
      return typeof value === 'string' && /^[A-Z0-9_]{1,64}$/.test(value) ? value : null;
    }

    // Pure response classification for tests and for the panel's loading state.
    function classifyPanelResponses(metaResponse, listResponse) {
      const meta = metaResponse ?? null;
      const list = listResponse ?? null;
      const errorCode = safeCode(meta?.body?.error?.code) ?? safeCode(list?.body?.error?.code) ?? null;
      const unpaired = [meta, list].some((r) => (r?.status === 503 && r.body?.error?.code === 'NOT_CONFIGURED') || (r?.status === 502 && ['GRANT_INVALID', 'GRANT_EXPIRED'].includes(r.body?.error?.code)));
      if (unpaired) return { status: 'unpaired', errorCode };
      if (!meta?.ok || !list?.ok) return { status: 'error', errorCode };
      if (!Array.isArray(list.body?.items)) return { status: 'error', errorCode: 'BACKEND_INVALID' };
      const backend = typeof meta.body?.backend?.version === 'string' ? meta.body.backend.version : null;
      return { status: 'ready', items: list.body.items, backend, errorCode: null };
    }

    async function readJson(url) {
      try {
        const response = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } });
        let body = null;
        try { body = await response.json(); } catch { body = null; }
        return { ok: response.ok, status: response.status, body };
      } catch {
        return { ok: false, status: 0, body: null };
      }
    }

    function Icon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 36 36', 'aria-hidden': true }, [
        h('rect', { key: 'a', x: 7, y: 6, width: 22, height: 6, rx: 2, fill: 'currentColor', opacity: 0.9 }),
        h('rect', { key: 'b', x: 7, y: 15, width: 22, height: 6, rx: 2, fill: 'currentColor', opacity: 0.65 }),
        h('rect', { key: 'c', x: 7, y: 24, width: 22, height: 6, rx: 2, fill: 'currentColor', opacity: 0.4 }),
      ]);
    }

    function makePanel(t) {
      return function Panel() {
        const [state, setState] = React.useState({ status: 'loading' });
        React.useEffect(() => {
          let alive = true;
          Promise.all([readJson(`${ROUTE}/meta`), readJson(`${ROUTE}/instances`)]).then(([meta, list]) => {
            if (!alive) return;
            setState(classifyPanelResponses(meta, list));
          });
          return () => { alive = false; };
        }, []);
        if (state.status === 'loading') return h('p', { style: { padding: 16, opacity: 0.7 } }, t('loading'));
        return h('div', { style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 8 } }, [
          h('strong', { key: 'title' }, t('title')),
          h('p', { key: 'readonly', style: { margin: 0, fontSize: 12, opacity: 0.7 } }, `${t('readOnly')} · ${t('readOnlyNote')}`),
          state.status === 'unpaired'
            ? h('div', { key: 'unpaired', role: 'status' }, [
                h('p', { key: 'u', style: { margin: 0 } }, t('unpaired')),
                h('p', { key: 'h', style: { margin: 0, opacity: 0.7, fontSize: 12 } }, t('unpairedHint')),
              ])
            : state.status === 'error'
              ? h('p', { key: 'err', role: 'status', style: { margin: 0 } }, `${t('diagUnavailable')}${state.errorCode ? ` (${state.errorCode})` : ''}`)
              : [
                  h('p', { key: 'backend', style: { opacity: 0.65, margin: 0, fontSize: 12 } }, `${t('backend')}: ${state.backend ?? t('diagUnavailable')}`),
                  state.items.length === 0
                    ? h('p', { key: 'empty', style: { opacity: 0.7 } }, t('noInstances'))
                    : h('ul', { key: 'list', style: { margin: 0, paddingLeft: 18 } }, state.items.map((item) => h('li', { key: String(item.id) }, `${item.name ?? item.id} — ${item.state ?? 'unknown'}`))),
                ],
        ]);
      };
    }

    return {
      inject: ['slots', 'locale'],
      classifyPanelResponses,
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, COPY), 'mc-panel-candidate: locale');
        const t = ctx.locale.bind(NS);
        ctx.slots.inject('main', function* () {
          yield ctx.slots.register({ name: 'main', key: 'mc-panel-candidate' }, makePanel(t));
        });
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'mc-panel-candidate', order: 30, label: () => t('label'),
        }, Icon));
      },
    };
  },
});
