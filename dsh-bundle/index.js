/**
 * MC-001 DSH 侧栏 Host 半（linked-local bundle，无 @deepseek-ai 运行时裸导入）。
 *
 * 设计约束：本 bundle 以 profile `link:` 目录安装，Node 从 checkout 解析模块，
 * 无法解析 DSH 安装内的 @deepseek-ai 包；因此这里只用 Node 内建 + 本地文件，
 * 通过公开的 ctx 服务接口（tools/credentials/webServer/connection）完成注册。
 * 不使用 defineTool 辅助函数：直接构造公开 ToolDefinition（name/description/
 * parameters JSON Schema/output{schema,render}/execute），见 dsh-tools 契约。
 * 所有动作显式 instanceId + 后端 Bearer ACL；token 只存凭据记录字符串键。
 */
import { assertAction, assertInstanceId, assertOutboundConfirmed, coded, readJsonCapped, validateBackendURL } from './host-contract.js';
import { createDshTranslatorTransport } from './translator-provider.js';
import { createDshBridgeHandler } from './bridge-handler.js';

const TOKEN_KEY = 'mc-tools/backend-token';
const BRIDGE_TOKEN_KEY = 'mc-tools/bridge-token';
const ROUTE_PREFIX = '/mc-tools';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** Public ToolDefinition shape (dsh-tools contracts.ts): output.schema + output.render are mandatory. */
function tool({ name, description, parameters, execute }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    },
    execute,
  };
}

function objectSchema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export function apply(ctx, config = {}) {
  const settings = {
    backendURL: validateBackendURL(config.backendURL ?? 'http://127.0.0.1:31000', { allowRemoteHTTPS: config.allowRemoteHTTPS === true }),
    requestTimeoutMs: Math.min(60000, Math.max(1000, Number(config.requestTimeoutMs) || 15000)),
    maxResponseBytes: Math.min(8 * 1024 * 1024, Math.max(4096, Number(config.maxResponseBytes) || 2 * 1024 * 1024)),
    bridgeTokenFile: String(config.bridgeTokenFile ?? ''),
    bridgeHosts: Array.isArray(config.bridgeHosts) ? config.bridgeHosts : ['127.0.0.1:60434', 'localhost:60434'],
  };

  async function token(key = TOKEN_KEY) {
    const record = await ctx.credentials.readRecord(key);
    if (!record || record.kind !== 'api-key' || typeof record.key !== 'string' || record.key.length === 0) {
      throw coded('NO_BACKEND_TOKEN', `尚未配置 MC 后端 token（凭据记录 ${key}）；请在凭据设置中保存，不写入配置`);
    }
    return record.key;
  }

  async function backend(path, { method = 'GET', body, signal, instanceId } = {}) {
    if (instanceId !== undefined) assertInstanceId(instanceId);
    const key = await token();
    const timeout = AbortSignal.timeout(settings.requestTimeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
      response = await fetch(`${settings.backendURL}${path}`, {
        method,
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          authorization: `Bearer ${key}`,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: combined,
      });
    } catch (error) {
      if (combined.aborted) throw coded(signal?.aborted ? 'CANCELLED' : 'BACKEND_TIMEOUT', '后端请求超时或已取消');
      throw coded('BACKEND_NETWORK', '后端不可达（不跟随重定向）');
    }
    if (!response.ok) {
      let message = `MC 后端返回 ${response.status}`;
      let errorCode = `BACKEND_${response.status}`;
      try {
        const data = await readJsonCapped(response, settings.maxResponseBytes);
        if (data?.error?.message) message = data.error.message;
        if (data?.error?.code) errorCode = data.error.code;
      } catch { /* keep status */ }
      throw coded(errorCode, message);
    }
    return readJsonCapped(response, settings.maxResponseBytes);
  }

  const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];

  ctx.tools.register(tool({
    name: 'mc_instances_list',
    description: '列出 MC 服务器实例（只读）。真实指标缺失时显示 null 与原因，不伪造 TPS/MSPT。',
    parameters: objectSchema({}),
    async execute(_args, exec) { return backend('/api/v1/instances', { signal: exec.signal }); },
  }));

  async function instanceAction(args, signal) {
    const instanceId = assertInstanceId(args.instanceId);
    const action = assertAction(args.action, { confirmDangerous: args.confirmDangerous });
    const body = { action };
    if (action === 'start') {
      if (args.trustJar !== true) throw coded('JAR_TRUST_REQUIRED', '启动需要用户明确确认 trustJar');
      if (typeof args.coreReceiptId !== 'string' || !UUID.test(args.coreReceiptId)) {
        throw coded('CORE_RECEIPT_REQUIRED', '启动需要当前核心安装收据 ID');
      }
      body.trustJar = true;
      body.coreReceiptId = args.coreReceiptId;
    }
    return backend(`/api/v1/instances/${encodeURIComponent(instanceId)}/actions`, { method: 'POST', body, signal, instanceId });
  }

  ctx.tools.register(tool({
    name: 'mc_instance_action',
    description: '启动、停止或保存指定实例（需 operate）。必须显式提供 instanceId。启动需要用户确认核心 JAR、提供当前核心收据 ID，并先在本机控制台完成 EULA 同意。保存等待游戏回执。',
    parameters: objectSchema({
      instanceId: { type: 'string', description: '目标实例 ID（必须显式给出）' },
      action: { type: 'string', description: 'start|stop|save|kill' },
      confirmDangerous: { type: 'boolean', description: 'kill 必须为 true' },
      trustJar: { type: 'boolean', description: 'start 时用户显式信任该实例 JAR（trustJar=true）' },
      coreReceiptId: { type: 'string', description: 'start 时用户在本机控制台核对的当前核心安装收据 ID' },
    }, ['instanceId', 'action']),
    async execute(args, exec) {
      return instanceAction(args, exec.signal);
    },
  }));

  ctx.tools.register(tool({
    name: 'mc_logs_tail',
    description: '读取指定实例最近日志（只读，1..200 条）。必须显式 instanceId。',
    parameters: objectSchema({
      instanceId: { type: 'string', description: '目标实例 ID' },
      limit: { type: 'number', description: '条数 1..200' },
    }, ['instanceId', 'limit']),
    async execute(args, exec) {
      const instanceId = assertInstanceId(args.instanceId);
      const limit = Math.max(1, Math.min(200, Math.floor(Number(args.limit) || 50)));
      return backend(`/api/v1/instances/${encodeURIComponent(instanceId)}/logs?limit=${limit}`, { signal: exec.signal, instanceId });
    },
  }));

  ctx.tools.register(tool({
    name: 'mc_backup_create',
    description: '为指定实例创建一致性快照（需 operate）。必须显式 instanceId；热备不支持时后端会要求停服。',
    parameters: objectSchema({ instanceId: { type: 'string', description: '目标实例 ID' } }, ['instanceId']),
    async execute(args, exec) {
      const instanceId = assertInstanceId(args.instanceId);
      return backend(`/api/v1/instances/${encodeURIComponent(instanceId)}/backups`, { method: 'POST', body: {}, signal: exec.signal, instanceId });
    },
  }));

  async function createAiPlan({ instanceId, source, targetLang, provider, confirmOutbound, confirmPaid, sessionId, signal }) {
    assertInstanceId(instanceId);
    assertOutboundConfirmed({ confirmOutbound, provider });
    return backend('/api/v1/ai/plan', {
      method: 'POST', signal, instanceId,
      body: { instanceId, text: source, targetLang, provider, confirmOutbound, confirmPaid, sessionId },
    });
  }

  async function confirmAiPlan({ planId, challenge, signal }) {
    return backend('/api/v1/ai/confirm', { method: 'POST', signal, body: { planId, challenge } });
  }

  async function applyAiPlan({ planId, challenge, targetLang, signal }) {
    return backend('/api/v1/ai/apply', { method: 'POST', signal, body: { planId, challenge, targetLang } });
  }

  ctx.tools.register(tool({
    name: 'mc_ai_translate',
    description: '用后端 AI 管线翻译指定实例的文本片段。首次外发必须 confirmOutbound=true（含 bing/google）；paid 路由首轮禁用（501）。plan 返回一次性 consentChallenge，confirm/apply 必须原样回传；后端按 session.instanceIds 做实例 ACL。',
    parameters: objectSchema({
      instanceId: { type: 'string', description: '目标实例 ID' },
      text: { type: 'string', description: '待翻译文本（后端会先掩码/脱敏）' },
      targetLang: { type: 'string', description: 'zh|zh-CN|en' },
      provider: { type: 'string', description: 'bing|google（paid 当前 501）' },
      confirmOutbound: { type: 'boolean', description: '首次外发确认，必须 true' },
    }, ['instanceId', 'text', 'targetLang', 'confirmOutbound']),
    async execute(args, exec) {
      const plan = await createAiPlan({ ...args, source: args.text, signal: exec.signal });
      const challenge = plan?.consentChallenge;
      if (typeof challenge !== 'string' || challenge.length === 0) throw coded('CONSENT_CHALLENGE_MISSING', '后端计划未返回 consentChallenge');
      await confirmAiPlan({ planId: plan.planId, challenge, signal: exec.signal });
      return applyAiPlan({ planId: plan.planId, challenge, targetLang: args.targetLang, signal: exec.signal });
    },
  }));

  // DSH translator bridge for the independent daemon (loopback + exact Host + same-origin only).
  const webServer = ctx.get('webServer');
  const dshTranslator = ctx.get('translator');
  const guard = {
    mask: (value) => ({ masked: value, tokens: [] }),
    unmask: (value) => ({ ok: true, text: value }),
    redact: (value) => ({ value, counts: {} }),
    checkBudget: () => {},
  };
  const dshTransport = dshTranslator ? createDshTranslatorTransport({ translator: dshTranslator, guard }) : null;
  if (webServer) {
    const bridgeHandler = createDshBridgeHandler({
      allowedHosts: settings.bridgeHosts,
      allowedOrigins: [],
      transport: dshTransport,
      async getToken() {
        const { lstatSync, readFileSync } = await import('node:fs');
        if (settings.bridgeTokenFile) {
          try {
            const st = lstatSync(settings.bridgeTokenFile);
            if (st.isSymbolicLink() || !st.isFile() || st.size < 16 || st.size > 4096) return null;
            if ((st.mode & 0o777) !== 0o600) return null;
            if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
            const value = readFileSync(settings.bridgeTokenFile, 'utf8').trim();
            return value.length >= 16 ? value : null;
          } catch { return null; }
        }
        const record = await ctx.credentials.readRecord(BRIDGE_TOKEN_KEY);
        return record?.kind === 'api-key' ? record.key : null;
      },
    });
    ctx.effect(() => webServer.register({ kind: 'exact', path: '/mc-tools/ai/dsh-bridge', handler: bridgeHandler }), 'mc-tools: dsh translator bridge');
  }

  // Panel data channel: exact Fetch routes on the authenticated Connection handler.
  const connection = ctx.get('connection');
  if (connection) {
    const json = (value, status = 200) => new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
    const fail = (error) => json({ error: { code: error?.code ?? 'PANEL_ERROR', message: error?.message ?? '请求失败' } }, error?.code === 'NO_BACKEND_TOKEN' ? 503 : 502);
    const disposeRoute = (register) => ctx.effect(() => {
      const dispose = register();
      return () => { void dispose(); };
    }, 'mc-tools: panel route');

    disposeRoute(() => connection.fetch.register({
      path: `/api${ROUTE_PREFIX}/instances`, methods: ['GET'], requestBody: 'buffered',
      async fetch(request) { try { return json(await backend('/api/v1/instances', { signal: request.signal })); } catch (e) { return fail(e); } },
    }));

    // Curated read-only meta for safe UI gating. Exact routes are owner-only by the
    // installed Connection contract (rpc-host denies non-owner with 403); this handler
    // never returns credentials or the full backend meta.
    disposeRoute(() => connection.fetch.register({
      path: `/api${ROUTE_PREFIX}/meta`, methods: ['GET'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const health = await backend('/health', { signal: request.signal });
          const meta = await backend('/api/v1/meta', { signal: request.signal });
          const base = new URL(settings.backendURL);
          const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
          const core = meta?.capabilities?.core ?? {};
          return json({
            schema: 'mc-tools/meta@1',
            backend: {
              version: typeof health?.version === 'string' ? health.version : (meta?.version ?? null),
              devBaseline: '0.1.11',
              eulaStartGate: core.eulaStartGate === true,
              actions: meta?.capabilities?.actions ?? null,
            },
            console: loopback ? { url: `http://${base.host}/app`, loopback: true } : { loopback: false },
            panel: { startRequiresLocalConsole: true },
          });
        } catch (error) { return fail(error); }
      },
    }));

    disposeRoute(() => connection.fetch.register({
      path: `/api${ROUTE_PREFIX}/actions`, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const body = await readJsonCapped(request, settings.maxResponseBytes);
          return json(await instanceAction(body, request.signal));
        } catch (e) { return fail(e); }
      },
    }));

    disposeRoute(() => connection.fetch.register({
      path: `/api${ROUTE_PREFIX}/ai/plan`, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const body = await readJsonCapped(request, settings.maxResponseBytes);
          return json(await createAiPlan({ instanceId: body.instanceId, source: body.text ?? body.source, targetLang: body.targetLang, provider: body.provider, confirmOutbound: body.confirmOutbound, confirmPaid: body.confirmPaid, sessionId: body.sessionId, signal: request.signal }));
        } catch (e) { return fail(e); }
      },
    }));

    disposeRoute(() => connection.fetch.register({
      path: `/api${ROUTE_PREFIX}/ai/confirm`, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const body = await readJsonCapped(request, settings.maxResponseBytes);
          return json(await confirmAiPlan({ planId: String(body.planId), challenge: String(body.challenge ?? ''), signal: request.signal }));
        } catch (e) { return fail(e); }
      },
    }));

    disposeRoute(() => connection.fetch.register({
      path: `/api${ROUTE_PREFIX}/ai/apply`, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        try {
          const body = await readJsonCapped(request, settings.maxResponseBytes);
          return json(await applyAiPlan({ planId: String(body.planId), challenge: String(body.challenge ?? ''), targetLang: body.targetLang, signal: request.signal }));
        } catch (e) { return fail(e); }
      },
    }));
  }
}

// No Config export: a linked-local bundle cannot resolve @deepseek-ai/schemastery.
// Config is read directly in apply() with defaults and loopback/HTTPS validation.
export const inject = ['tools', 'credentials'];
