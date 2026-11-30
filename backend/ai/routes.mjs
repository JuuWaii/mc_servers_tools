/**
 * 后端 AI 路由（runtime 挂载点）：handle({req,res,url,session,parts,services,config,bus}) -> true/false。
 * 运行契约：parts 是 path 段数组；请求体从 req 流读取（IncomingMessage 无 signal，用 close/aborted+timeout）。
 * session.instanceIds：null/undefined = admin 全实例；数组 = 仅这些实例；其它 = 拒绝。
 * 计划绑定 actor（session.id/sessionId），TTL+数量/字节预算；paid 需 confirmPaid+sessionId，apply 再校验。
 */
import { randomBytes } from 'node:crypto';
import { closeSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { maskText, unmaskText } from './src/tokens.js';
import { redactString } from './src/redact.js';
import { createBudget, createRateLimiter } from './src/budget.js';
import { createMemoryTranslationCache, sha256 } from './src/cache.js';
import { createOverlayService } from './overlay-service.mjs';
import { createOpenAICompatible } from './src/openai.js';
import { isDshBridgeTranslator } from './src/dsh-bridge.js';
import { applyPlan, createPlanStore, planFile, readSafePlanFile } from './src/pipeline.js';
import { createRollbackStore } from './src/rollback-store.js';
import { assertTranslationFilePath } from './src/structured-file.js';
import { handleAiSettings } from './settings-routes.mjs';
import { AiSettingsError, getAiProviderSettings } from './provider-settings.mjs';

/** Root comes only from the runtime instance service (live authorization), never from client/remote config. */
function rootFromRuntime(services, instanceId) {
  const svc = services?.instanceService;
  if (!svc) { const e = new Error('runtime 未注入 services.instanceService，拒绝使用配置根目录'); e.code = 'INSTANCE_SERVICE_UNAVAILABLE'; throw e; }
  for (const fn of ['rootFor', 'getRoot', 'resolveRoot']) {
    if (typeof svc[fn] === 'function') { const root = svc[fn](instanceId); if (typeof root === 'string') return root; }
  }
  const e = new Error('instanceService 未提供该实例的实时根目录'); e.code = 'UNKNOWN_INSTANCE'; throw e;
}

function translatorFrom(provider, config, targetLang, selectedProvider, signal) {
  if (provider && typeof provider.translate === 'function') {
    if (provider.__testOnly !== true && !isDshBridgeTranslator(provider)) {
      const e = new Error('仅接受 runtime 正式注入或明确 __testOnly 的 provider；production 不得选 mock');
      e.code = 'TEST_PROVIDER_NOT_ALLOWED';
      throw e;
    }
    return async (masked) => {
      const spec = provider.resolve({ text: masked, targetLanguage: targetLang, provider: selectedProvider });
      return provider.translate(spec, signal);
    };
  }
  const openai = providerFromConfig(config);
  if (!openai) { const e = new Error('未配置 provider（services.translator 或 config.ai.baseURL/apiKeyEnv/model）'); e.code = 'AI_PROVIDER_NOT_CONFIGURED'; throw e; }
  return async (masked) => (await openai.translateTexts([masked], { targetLang, signal }))[0];
}

function providerFromConfig(config) {
  const ai = config?.ai ?? {};
  if (!ai.baseURL || !ai.model) return null;
  const keyName = ai.apiKeyEnv;
  const apiKey = keyName ? process.env[keyName] : undefined;
  if (!apiKey) {
    const error = new Error(`缺少 API key：请设置环境变量 ${keyName || '(apiKeyEnv)'}（值不入配置/日志/URL）`);
    error.code = 'AI_KEY_MISSING';
    throw error;
  }
  return createOpenAICompatible({ baseURL: ai.baseURL, apiKey, model: ai.model, timeoutMs: Number(ai.timeoutMs) || 30000 });
}

function outboundProvider(config, services) {
  const store = getAiProviderSettings(config, services);
  const current = store?.effective();
  if (current?.saved && !current.enabled) throw new AiSettingsError(409, 'AI_PROVIDER_DISABLED', 'AI 服务已停用。');
  return {
    revision: current?.revision,
    signal: current?.signal,
    managed: current && !current.environment,
    client: current ? store.openai(current) : null,
    label: current?.provider?.kind,
    model: current?.provider?.model,
  };
}

function adaptOpenAi(client) {
  return client && {
    resolve: request => request,
    translate: async (request, signal) => (await client.translateTexts([request.text], { targetLang: request.targetLanguage, signal }))[0],
  };
}

const PLANS = new Map();
const FILE_PLANS = new Map();
const FILE_CACHES = new WeakMap();

function instanceTranslationCache(services, session, instanceId) {
  let cache = FILE_CACHES.get(services);
  if (!cache) {
    cache = createMemoryTranslationCache();
    FILE_CACHES.set(services, cache);
  }
  const scope = JSON.stringify([sessionKey(session), session.actor, instanceId]);
  const keyFor = key => sha256(scope + key);
  return {
    get: key => cache.get(keyFor(key)),
    put: (key, text) => cache.put(keyFor(key), text),
  };
}

function outboundBudget(config) {
  return createBudget({
    maxChars: Number(config?.ai?.maxChars) || 40000,
    maxCalls: Number(config?.ai?.maxCalls) || 10,
    maxTokens: Number(config?.ai?.maxTokens) || 10000,
  });
}
const FILE_PLAN_STORE = createPlanStore();
const FILE_ROLLBACKS = createRollbackStore();

/** Lazy TTL prune for both the plan map and the plan store's underlying map. */
function pruneFilePlans(now = Date.now()) {
  for (const [id, entry] of FILE_PLANS) {
    if (now - entry.createdAtMs > TTL_MS) {
      FILE_PLANS.delete(id);
      FILE_PLAN_STORE.delete(entry.pipeId);
    }
  }
}
const MAX_FILE_PLANS = 50;
const TARGET_LANGS = new Set(['zh', 'zh-CN', 'en']);
const PAID_PROVIDERS = new Set(['deepseek-account', 'deepseek-official']);
const PROVIDERS = new Set(['bing', 'google', ...PAID_PROVIDERS]);
const PLAN_WINDOW_MS = 60000;
const PLAN_MAX_PER_WINDOW = 20;
const planHits = new Map();
function sessionKey(session) { return session?.sessionId; }
function checkPlanRate(key) {
  const now = Date.now();
  const hits = (planHits.get(key) ?? []).filter((t) => now - t < PLAN_WINDOW_MS);
  if (hits.length >= PLAN_MAX_PER_WINDOW) { const e = new Error('计划创建频率超限'); e.code = 'RATE_LIMITED'; throw e; }
  hits.push(now); planHits.set(key, hits);
}
function assertInputs(body) {
  const lang = String(body.targetLang ?? 'zh');
  if (!TARGET_LANGS.has(lang)) { const e = new Error(`targetLang 不在白名单：${lang}`); e.code = 'UNSUPPORTED_LANGUAGE'; throw e; }
  const provider = String(body.provider ?? 'bing');
  if (!PROVIDERS.has(provider)) { const e = new Error(`provider 不在白名单：${provider}`); e.code = 'UNSUPPORTED_PROVIDER'; throw e; }
  return { lang, provider };
}

const LIMITER = createRateLimiter({ maxPerWindow: 120, windowMs: 60000 });
const TTL_MS = 10 * 60 * 1000;
const MAX_PLANS = 100;
const MAX_PLAN_BYTES = 1024 * 1024;
const MAX_SOURCE_CHARS = 8000;
const MAX_BODY_BYTES = 65536;

let SEND = null;
function json(res, status, body) {
  if (typeof SEND === 'function') return SEND(res, status, body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function fail(res, status, code, message) { json(res, status, { error: { code, message } }); }
function actorOf(session) { return session?.actor ?? null; } // runtime 正式字段 actor，不猜 id
function hasOperateScope(session) {
  const scopes = session?.scopes ?? session?.scope;
  return Array.isArray(scopes) && scopes.includes('operate');
}
const ROLLBACK_FAILURES = Object.freeze({
  NO_CHANGES: [400, '计划中没有可写入的译文'],
  ROLLBACK_CONFLICT: [409, '文件在翻译后被修改，拒绝回退覆盖'],
  FORBIDDEN: [403, '回退未授权'], INSTANCE_MISMATCH: [403, '实例根已变化'],
  SYMLINK_ESCAPE: [400, '路径包含符号链接，拒绝读写'], HARDLINK_REJECTED: [400, '目标文件存在硬链接，拒绝读写'],
  NOT_A_FILE: [400, '目标不是普通文件'], FILE_TOO_LARGE: [400, '文件超过支持的计划大小上限'],
  INVALID_UTF8: [400, '文件不是合法 UTF-8'], BOM_REJECTED: [400, '文件包含 BOM，拒绝翻译'], FILE_RACE: [400, '文件在读取期间发生变化'],
  FILE_OPEN_FAILED: [400, '无法安全打开目标文件'], FILE_LIMIT: [400, '文件大小上限无效'],
  ROLLBACK_ALREADY_USED: [409, '运单已被消费'], UNKNOWN_RUN: [404, '运单不存在或不属于当前会话'],
});
function rollbackFailure(error) {
  const known = ROLLBACK_FAILURES[error?.code];
  return known ? [known[0], error.code, known[1]] : [400, 'ROLLBACK_FAILED', '回退失败'];
}
async function withFileWriteLock(services, instanceId, operationId, write) {
  if (!services.instanceLocks) return write();
  return services.instanceLocks.withLock(instanceId, { purpose: 'config-write', waitMs: 0, operationId }, write);
}

function fileLockFailure(res, error) {
  if (error?.code === 'INSTANCE_BUSY' || error?.code === 'LOCK_TIMEOUT') {
    fail(res, 409, error.code, '实例正在执行其他互斥操作，请稍后重试');
  } else {
    fail(res, 503, 'LOCK_UNAVAILABLE', '实例操作锁服务不可用');
  }
  return true;
}
function authorize(session, instanceId) {
  if (!instanceId) return 'instanceId required';
  const ids = session?.instanceIds;
  if (ids === null || ids === undefined) return null; // admin: all instances
  if (!Array.isArray(ids)) return 'session has no valid instance scope';
  return ids.includes(instanceId) ? null : 'instance not authorized for this session';
}
function sweep(now) { for (const [id, p] of PLANS) if (now - p.createdAtMs > TTL_MS) PLANS.delete(id); }
function totalBytes() { let n = 0; for (const p of PLANS.values()) n += p.bytes; return n; }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = []; let overflow = false;
    const onAbort = () => reject(Object.assign(new Error('request aborted'), { code: 'CANCELLED' }));
    req.on('aborted', onAbort);
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { overflow = true; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      req.off('aborted', onAbort);
      if (overflow) return reject(Object.assign(new Error('body too large'), { code: 'BODY_TOO_LARGE' }));
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}
async function bodyOf(req) { const raw = await readBody(req); if (!raw) return {}; try { return JSON.parse(raw); } catch { throw Object.assign(new Error('invalid JSON body'), { code: 'BAD_BODY' }); } }

export async function handle({ req, res, url, session, parts, services, config, readJson, sendJson, requestId }) {
  const path = Array.isArray(parts) && parts.length ? '/' + parts.join('/') : (url?.pathname ?? '');
  if (!path.startsWith('/api/v1/ai/')) return false;
  if (path === '/api/v1/ai/settings' || path === '/api/v1/ai/settings/test') {
    return handleAiSettings({ path, req, res, session, config, services, requestId, read: readJson ?? bodyOf,
      send: sendJson ?? ((target, status, body) => {
        target.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        target.end(JSON.stringify(body));
      }) });
  }
  const method = req?.method ?? 'GET';
  const actor = actorOf(session);
  SEND = typeof sendJson === 'function' ? sendJson : null;
  if (!actor) { fail(res, 401, 'UNAUTHORIZED', '需要已认证会话'); return true; }
  if (path.startsWith('/api/v1/ai/') && (typeof session?.sessionId !== 'string' || session.sessionId.length === 0)) {
    fail(res, 401, 'SESSION_ID_REQUIRED', 'runtime sessionStore 必须提供稳定 token-hash 派生 sessionId（不得用 actor 代替）'); return true;
  }
  if (!hasOperateScope(session)) { fail(res, 403, 'SCOPE_REQUIRED', '需要 operate 授权（instanceIds 不是 admin 依据）'); return true; }

  try {
    if (path === '/api/v1/ai/plan' && method === 'POST') {
      const body = readJson ? await readJson(req) : await bodyOf(req);
      const err = authorize(session, body.instanceId);
      if (err) { fail(res, 403, 'INSTANCE_FORBIDDEN', err); return true; }
      if (body.confirmOutbound !== true) { fail(res, 428, 'OUTBOUND_CONSENT_REQUIRED', '首次外发必须确认'); return true; }
      let inputs;
      try { inputs = assertInputs(body); checkPlanRate(sessionKey(session)); } catch (error) { fail(res, error.code === 'RATE_LIMITED' ? 429 : 400, error.code, error.message); return true; }
      if (typeof body.text !== 'string' || body.text.length === 0 || body.text.length > MAX_SOURCE_CHARS) {
        fail(res, 400, 'BAD_SOURCE', `source 必须是 1..${MAX_SOURCE_CHARS} 字符字符串`); return true;
      }
      const { masked } = maskText(body.text);
      const redacted = redactString(masked);
      const active = outboundProvider(config, services);
      const preview = {
        provider: active.managed ? active.label : inputs.provider,
        model: active.model ?? config?.ai?.model ?? null,
        targetLang: inputs.lang,
        chars: body.text.length,
        maskedTokens: (masked.match(/⟦T\d+⟧/g) ?? []).length,
        redactions: redacted.counts,
        maskedPreview: redacted.value.slice(0, 160),
      };
      if (typeof body.text !== 'string' || body.text.length === 0 || body.text.length > MAX_SOURCE_CHARS) {
        fail(res, 400, 'BAD_SOURCE', `source 必须是 1..${MAX_SOURCE_CHARS} 字符字符串`); return true;
      }
      const provider = inputs.provider;
      const paid = PAID_PROVIDERS.has(provider);
      if (paid) { fail(res, 501, 'UNIMPLEMENTED_PAID', '首轮 paid 路由未实现；sessionId 不能由请求体任意指定，需 Host 从 exec.agent.id 派生可信会话后接线'); return true; }
      const now = Date.now(); sweep(now);
      const bytes = Buffer.byteLength(body.text);
      if (PLANS.size >= MAX_PLANS || totalBytes() + bytes > MAX_PLAN_BYTES) { fail(res, 429, 'PLAN_BUDGET_EXCEEDED', '计划数量/字节预算已满'); return true; }
      const planId = `plan_${now.toString(16)}_${Math.random().toString(16).slice(2)}`;
      const consentChallenge = randomBytes(16).toString('hex');
      PLANS.set(planId, { planId, actor, sessionKey: sessionKey(session), consentChallenge, instanceId: body.instanceId, source: body.text, targetLang: inputs.lang, provider, providerRevision: active.revision, confirmPaid: body.confirmPaid === true, sessionId: body.sessionId ?? null, bytes, confirmed: false, createdAtMs: now });
      json(res, 200, { planId, chars: body.text.length, requiresPaidConsent: paid, preview, consentChallenge });
      return true;
    }

    const match = path.match(/^\/api\/v1\/ai\/(confirm|apply)$/);
    if (match && method === 'POST') {
      const body = readJson ? await readJson(req) : await bodyOf(req);
      const id = String(body.planId ?? '');
      const entry = PLANS.get(id);
      if (!entry || entry.actor !== actor || entry.sessionKey !== sessionKey(session)) { fail(res, 404, 'UNKNOWN_PLAN', '计划不存在或不属于当前会话'); return true; }
      if (Date.now() - entry.createdAtMs > TTL_MS) { PLANS.delete(id); fail(res, 410, 'PLAN_EXPIRED', '计划已过期'); return true; }
      const active = outboundProvider(config, services);
      if (entry.providerRevision !== active.revision) {
        PLANS.delete(id);
        fail(res, 409, 'AI_PROVIDER_CHANGED', '翻译服务设置已变化，请重新生成计划并确认发送。');
        return true;
      }
      if (match[1] === 'confirm') {
        if (typeof body.challenge !== 'string' || entry.consentChallenge === undefined || body.challenge !== entry.consentChallenge) {
          fail(res, 403, 'CONSENT_CHALLENGE_INVALID', '需要一次性 consent challenge（与 plan 创建响应一致）'); return true;
        }
        delete entry.consentChallenge; // single use
        entry.confirmed = true;
        try { services?.audit?.append?.({ actor: session.actor, action: 'ai.outbound.confirm', detail: { planId: id, instanceId: entry.instanceId, provider: entry.provider, targetLang: entry.targetLang, chars: entry.source.length }, requestId: null }); } catch { /* audit best effort, never changes outcome */ }
        json(res, 200, { confirmed: true, planId: id, audit: Boolean(services?.audit?.append) });
        return true;
      }
      if (entry.confirmed !== true) { fail(res, 412, 'CONFIRM_REQUIRED', '计划尚未确认'); return true; }
      const acl = authorize(session, entry.instanceId);
      if (acl) { fail(res, 403, 'INSTANCE_FORBIDDEN', acl); return true; }
      const paidProvider = PAID_PROVIDERS.has(entry.provider);
      if (paidProvider) { fail(res, 501, 'UNIMPLEMENTED_PAID', '首轮 paid 路由未实现'); return true; }

      const budget = outboundBudget(config);
      try { budget.reserve(entry.source); } catch (error) { fail(res, 413, error.code ?? 'BUDGET_EXCEEDED', error.message); return true; }
      try { await LIMITER.acquire(); } catch (error) { fail(res, 429, error.code ?? 'RATE_LIMITED', error.message); return true; }
      let provider = active.managed ? adaptOpenAi(active.client) : services?.translator;
      let spec = null;
      if (!active.managed && (!provider || typeof provider.translate !== 'function')) {
        try {
          provider = adaptOpenAi(active.client ?? providerFromConfig(config));
        } catch (error) { fail(res, 501, error.code ?? 'AI_PROVIDER_NOT_CONFIGURED', error.message); return true; }
      }
      if (!provider || typeof provider.translate !== 'function') { fail(res, 501, 'AI_PROVIDER_NOT_CONFIGURED', '未配置 services.translator 或 OpenAI-compatible：config.ai={baseURL,apiKeyEnv,model}'); return true; }
      const { masked, tokens } = maskText(entry.source);
      const redacted = redactString(masked);
      if (Object.keys(redacted.counts).length > 0) { fail(res, 422, 'SENSITIVE_SOURCE', '源文本包含敏感值，拒绝外发'); return true; }
      spec = provider.resolve({ text: redacted.value, targetLanguage: entry.targetLang, provider: entry.provider, ...(paidProvider ? { sessionId: entry.sessionId } : {}) });
      const abort = new AbortController();
      const onAbort = () => abort.abort(Object.assign(new Error('client disconnected'), { code: 'CANCELLED' }));
      res.once('close', onAbort);
      const timeout = AbortSignal.timeout(Math.max(1000, Number(config?.ai?.timeoutMs) || 30000));
      const signal = AbortSignal.any([abort.signal, timeout, ...(active.signal ? [active.signal] : [])]);
      let translated;
      try {
        signal.throwIfAborted();
        translated = await provider.translate(spec, signal);
        signal.throwIfAborted();
      }
      finally { res.off('close', onAbort); }
      const restored = unmaskText(translated, tokens);
      if (!restored.ok) { fail(res, 502, 'TOKEN_INTEGRITY', restored.reason); return true; }
      PLANS.delete(id);
      json(res, 200, { ok: true, text: restored.text, provider: active.managed ? active.label : entry.provider });
      return true;
    }
    if ((path === '/api/v1/ai/plan-file' || path === '/api/v1/ai/apply-file') && method === 'POST') {
      const body = readJson ? await readJson(req) : await bodyOf(req);
      if (path === '/api/v1/ai/plan-file') {
        const acl = authorize(session, body.instanceId);
        if (acl) { fail(res, 403, 'INSTANCE_FORBIDDEN', acl); return true; }
        if (body.confirmOutbound !== true) { fail(res, 428, 'OUTBOUND_CONSENT_REQUIRED', '文件计划生成即外发，必须 confirmOutbound=true'); return true; }
        let fileInputs;
        try { fileInputs = assertInputs(body); checkPlanRate(sessionKey(session)); } catch (error) { fail(res, error.code === 'RATE_LIMITED' ? 429 : 400, error.code, error.message); return true; }
        if (PAID_PROVIDERS.has(fileInputs.provider)) {
          fail(res, 501, 'UNIMPLEMENTED_PAID', '付费渠道暂未开放'); return true;
        }
        const active = outboundProvider(config, services);
        if (active.managed ? !active.client : !services?.translator && !active.client && !config?.ai?.baseURL) {
          fail(res, 501, 'AI_PROVIDER_NOT_CONFIGURED', 'providerConfigured=false：未注入 services.translator 且未配置 OpenAI-compatible'); return true;
        }
        let root;
        let rootStat;
        try { root = realpathSync(rootFromRuntime(services, body.instanceId)); rootStat = statSync(root); } catch (error) { fail(res, error.code === 'INSTANCE_SERVICE_UNAVAILABLE' ? 503 : 404, error.code, error.message); return true; }
        const type = body.type ?? 'json';
        const relPath = body.relPath;
        try { assertTranslationFilePath(type, relPath); }
        catch (error) { fail(res, 400, error.code, error.message); return true; }
        pruneFilePlans();
        if (FILE_PLANS.size >= MAX_FILE_PLANS) { fail(res, 429, 'PLAN_BUDGET_EXCEEDED', '文件计划数量预算已满'); return true; }
        const abort = new AbortController();
        const onAbort = () => abort.abort(Object.assign(new Error('client disconnected'), { code: 'CANCELLED' }));
        res.once('close', onAbort);
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(Math.max(1000, Number(config?.ai?.timeoutMs) || 30000)),
          ...(active.signal ? [active.signal] : [])]);
        try {
          const safe = readSafePlanFile(root, resolve(root, relPath));
          let content;
          try { content = safe.text; } finally { closeSync(safe.fd); }
          const budget = outboundBudget(config);
          const translate = active.client && (active.managed || !services?.translator)
            ? async text => (await active.client.translateTexts([text], { targetLang: fileInputs.lang, signal }))[0]
            : translatorFrom(services?.translator, config, fileInputs.lang, fileInputs.provider, signal);
          const plan = await planFile({
            instanceId: body.instanceId, relPath, type, content,
            targetLang: fileInputs.lang, provider: active.managed ? active.label : fileInputs.provider,
            model: active.model ?? config?.ai?.model ?? '',
            cache: instanceTranslationCache(services, session, body.instanceId),
            async translator(masked) {
              signal.throwIfAborted();
              budget.reserve(masked);
              await LIMITER.acquire(signal);
              return translate(masked);
            },
          });
          signal.throwIfAborted();
          const pipeId = FILE_PLAN_STORE.put(plan);
          const planId = `fp_${Date.now().toString(16)}_${Math.random().toString(16).slice(2)}`;
          const consentChallenge = randomBytes(16).toString('hex');
          FILE_PLANS.set(planId, { planId, pipeId, actor, sessionKey: sessionKey(session), consentChallenge, instanceId: body.instanceId, relPath: plan.relPath, root, rootDev: rootStat.dev, rootIno: rootStat.ino, confirmed: false, createdAtMs: Date.now() });
          json(res, 200, { planId, instanceId: body.instanceId, relPath: plan.relPath, baseHash: plan.baseHash, afterHash: plan.afterHash, changed: plan.changed, segments: plan.segments, consentChallenge });
          return true;
        } catch (error) {
          const status = {
            AI_PROVIDER_NOT_CONFIGURED: 501, TOKEN_INTEGRITY: 422, BUDGET_EXCEEDED: 413, RATE_LIMITED: 429,
          }[error.code] ?? 400;
          fail(res, status, error.code ?? 'PLAN_FAILED', error.message);
          return true;
        }
        finally { res.off('close', onAbort); }
      }
      pruneFilePlans();
      const entry = FILE_PLANS.get(String(body.planId ?? ''));
      if (!entry || entry.actor !== actor || entry.sessionKey !== sessionKey(session)) { fail(res, 404, 'UNKNOWN_PLAN', '文件计划不存在或不属于当前会话'); return true; }
      if (body.confirm !== true) { fail(res, 428, 'CONFIRM_REQUIRED', '真实文件写入需要用户明确确认（confirm=true）'); return true; }
      if (typeof body.challenge !== 'string' || entry.consentChallenge === undefined || body.challenge !== entry.consentChallenge) {
        fail(res, 403, 'CONSENT_CHALLENGE_INVALID', '需要一次性 consent challenge'); return true;
      }
      const acl = authorize(session, entry.instanceId);
      if (acl) { fail(res, 403, 'INSTANCE_FORBIDDEN', acl); return true; }
      try {
        return await withFileWriteLock(services, entry.instanceId, `ai:apply:${entry.planId}`, async () => {
          pruneFilePlans();
          if (FILE_PLANS.get(entry.planId) !== entry || body.challenge !== entry.consentChallenge) {
            fail(res, 404, 'UNKNOWN_PLAN', '文件计划已失效或被使用'); return true;
          }
          delete entry.consentChallenge;
          // Root was canonical and dev/ino-pinned at plan creation. Reject a replaced
          // root before any writer/capacity reservation.
          let liveRoot;
          let liveStat;
          try { liveRoot = realpathSync(rootFromRuntime(services, entry.instanceId)); liveStat = statSync(liveRoot); }
          catch { fail(res, 409, 'INSTANCE_MISMATCH', '实例根不可用或已变化'); return true; }
          if (liveRoot !== entry.root || liveStat.dev !== entry.rootDev || liveStat.ino !== entry.rootIno) {
            fail(res, 409, 'INSTANCE_MISMATCH', '实例根在计划后已变化'); return true;
          }
          // Reserve rollback capacity BEFORE writing; a full store must not apply a
          // file and then silently drop its rollback document.
          FILE_PLAN_STORE.confirm(entry.pipeId);
          const plan = FILE_PLAN_STORE.get(entry.pipeId);
          const reservation = FILE_ROLLBACKS.reserve(plan.rollbackBytes ?? 0);
          if (reservation === null) {
            FILE_PLANS.delete(entry.planId); FILE_PLAN_STORE.delete(entry.pipeId);
            fail(res, 429, 'ROLLBACK_CAPACITY', '回退容量已满，未写入文件；请稍后重试'); return true;
          }
          try {
            const applied = await applyPlan({
              planId: entry.pipeId, store: FILE_PLAN_STORE,
              resolveRoot: (id) => rootFromRuntime(services, id),
              authorize: async ({ instanceId }) => (authorize(session, instanceId) ? false : true),
              expectedRoot: { root: entry.root, dev: entry.rootDev, ino: entry.rootIno },
            });
            FILE_PLANS.delete(entry.planId);
            FILE_PLAN_STORE.delete(entry.pipeId);
            const committed = FILE_ROLLBACKS.commit(reservation, {
              runId: applied.runId, actor, sessionKey: sessionKey(session), instanceId: entry.instanceId,
              relPath: entry.relPath, root: applied.root, rootDev: entry.rootDev, rootIno: entry.rootIno,
              rollback: (authorizeOverride) => applied.rollback({ authorize: authorizeOverride }),
            });
            if (!committed) {
              // The reservation is exclusive; this is a store invariant failure. Never
              // leave a written file without a rollback handle: attempt immediate undo.
              try { await applied.rollback(); } catch { /* report fail closed below */ }
              fail(res, 500, 'ROLLBACK_STORE_FAILED', '回退句柄未能保存，已尝试撤销写入'); return true;
            }
            json(res, 200, { applied: true, instanceId: entry.instanceId, relPath: entry.relPath, beforeHash: applied.beforeHash, afterHash: applied.afterHash, runId: applied.runId });
            return true;
          } catch (error) {
            FILE_ROLLBACKS.cancel(reservation);
            FILE_PLANS.delete(entry.planId); FILE_PLAN_STORE.delete(entry.pipeId);
            const known = ROLLBACK_FAILURES[error?.code];
            fail(res, known ? known[0] : 400, error?.code ?? 'APPLY_FAILED', known ? known[1] : '文件写入失败'); return true;
          }
        });
      } catch (error) {
        return fileLockFailure(res, error);
      }
    }

    if (path === '/api/v1/ai/rollback-file' && method === 'POST') {
      const body = readJson ? await readJson(req) : await bodyOf(req);
      if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'runId')) {
        fail(res, 400, 'BAD_BODY', 'body 必须且只能包含 runId'); return true;
      }
      if (typeof body.runId !== 'string' || body.runId.length === 0 || body.runId.length > 200) { fail(res, 400, 'BAD_RUN_ID', 'runId 必填'); return true; }
      if (!hasOperateScope(session)) { fail(res, 403, 'SCOPE_REQUIRED', '需要 operate 授权'); return true; }
      const run = FILE_ROLLBACKS.get(body.runId);
      if (!run || run.actor !== actor || run.sessionKey !== sessionKey(session)) { fail(res, 404, 'UNKNOWN_RUN', '运单不存在或不属于当前会话'); return true; }
      const acl = authorize(session, run.instanceId);
      if (acl) { fail(res, 403, 'INSTANCE_FORBIDDEN', acl); return true; }
      try {
        return await withFileWriteLock(services, run.instanceId, `ai:rollback:${body.runId}`, async () => {
          // Recheck the live instance root before invoking the captured handle.
          let currentRoot;
          let currentStat;
          try { currentRoot = realpathSync(rootFromRuntime(services, run.instanceId)); currentStat = statSync(currentRoot); }
          catch { fail(res, 404, 'UNKNOWN_INSTANCE', '实例根不可用'); return true; }
          if (currentRoot !== run.root || currentStat.dev !== run.rootDev || currentStat.ino !== run.rootIno) {
            fail(res, 409, 'INSTANCE_MISMATCH', '实例根在回退前已变化'); return true;
          }
          // One-use claim is synchronous before any await; a competing rollback loses.
          if (!FILE_ROLLBACKS.consume(body.runId, run)) { fail(res, 409, 'ROLLBACK_ALREADY_USED', '运单已被消费'); return true; }
          try {
            const authorizeRollback = async ({ instanceId }) => (authorize(session, instanceId) ? false : true);
            const result = await run.rollback(authorizeRollback);
            json(res, 200, { rolledBack: true, runId: body.runId, instanceId: run.instanceId, relPath: run.relPath, restoredHash: result.restoredHash });
            return true;
          } catch (error) {
            const [status, code, message] = rollbackFailure(error);
            fail(res, status, code, message);
            return true;
          }
        });
      } catch (error) {
        return fileLockFailure(res, error);
      }
    }

    if (path === '/api/v1/ai/overlay' && (method === 'GET' || method === 'POST')) {
      if (!services?.instanceService) { fail(res, 503, 'INSTANCE_SERVICE_UNAVAILABLE', 'runtime 未注入 services.instanceService；不接受配置根目录'); return true; }
      let overlays;
      try {
        overlays = createOverlayService({
          resolveRoot: (id) => rootFromRuntime(services, id),
          dir: String(config?.ai?.overlayDir ?? '.local/ai-overlay'),
        });
      } catch (error) { fail(res, 503, error.code ?? 'INSTANCE_SERVICE_UNAVAILABLE', error.message); return true; }
      if (method === 'GET') {
        const instanceId = url.searchParams.get('instanceId');
        const acl = authorize(session, instanceId);
        if (acl) { fail(res, 403, 'INSTANCE_FORBIDDEN', acl); return true; }
        json(res, 200, { items: overlays.list(instanceId, url.searchParams.get('relPath') ?? undefined) });
        return true;
      }
      const body = readJson ? await readJson(req) : await bodyOf(req);
      const acl = authorize(session, body.instanceId);
      if (acl) { fail(res, 403, 'INSTANCE_FORBIDDEN', acl); return true; }
      if (typeof body.relPath !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*\.json$/.test(body.relPath) || body.relPath.split('/').includes('..')) { fail(res, 400, 'UNSUPPORTED_PATH', 'overlay 仅允许实例内 .json 路径'); return true; }
      try { json(res, 200, overlays.put(body)); return true; } catch (error) { fail(res, 400, error.code ?? 'OVERLAY_INVALID', error.message); return true; }
    }
    return false;
  } catch (error) {
    if (error instanceof AiSettingsError) { fail(res, error.status, error.code, error.message); return true; }
    fail(res, error?.code === 'BODY_TOO_LARGE' ? 413 : error?.code === 'BAD_BODY' ? 400 : 500, error?.code ?? 'AI_FAILED', error?.message ?? 'AI 路由失败');
    return true;
  }
}
