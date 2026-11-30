/**
 * 纯 Host 契约逻辑（不 import 任何 @deepseek-ai 包）：配置校验、动作白名单、
 * 外发同意门禁、token guard、响应大小上限。可被 tests/ai 直接单测。
 */
export const ALLOWED_ACTIONS = ['start', 'stop', 'save', 'restart', 'save-on', 'save-off', 'kill'];
export const DANGEROUS_ACTIONS = new Set(['kill', 'save-off']);
const INSTANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function assertInstanceId(instanceId) {
  if (typeof instanceId !== 'string' || !INSTANCE_ID_RE.test(instanceId)) {
    const error = new Error('必须显式提供合法的 instanceId（不依赖 UI 当前选择）');
    error.code = 'INSTANCE_REQUIRED';
    throw error;
  }
  return instanceId;
}

export function assertAction(action, { confirmDangerous = false } = {}) {
  if (!ALLOWED_ACTIONS.includes(action)) {
    const error = new Error(`不允许的动作：${action}（白名单：${ALLOWED_ACTIONS.join('|')}）`);
    error.code = 'ACTION_NOT_ALLOWED';
    throw error;
  }
  if (DANGEROUS_ACTIONS.has(action) && confirmDangerous !== true) {
    const error = new Error(`危险动作 ${action} 需要单独确认（confirmDangerous=true）`);
    error.code = 'DANGEROUS_CONFIRM_REQUIRED';
    throw error;
  }
  return action;
}

/**
 * loopback http/https 默认允许；非 loopback 只有显式 allowRemoteHTTPS=true 且 https 才允许。
 */
export function validateBackendURL(raw, { allowRemoteHTTPS = false } = {}) {
  let url;
  try { url = new URL(String(raw)); } catch { throw coded('INVALID_BACKEND_URL', 'backendURL 不是合法 URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw coded('INVALID_BACKEND_URL', '只支持 http/https');
  if (url.username || url.password) throw coded('INVALID_BACKEND_URL', 'backendURL 不得包含用户名/密码');
  if (/(^|[?&])(api[_-]?key|key|token|access_token|authorization)=/i.test(url.search)) throw coded('INVALID_BACKEND_URL', 'backendURL 不得携带 token 查询参数');
  const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  if (!loopback && !(allowRemoteHTTPS === true && url.protocol === 'https:')) {
    throw coded('REMOTE_BACKEND_NOT_ALLOWED', '非 loopback 后端需显式 allowRemoteHTTPS=true 且使用 https（R8 远程未完整实现）');
  }
  return url.toString().replace(/\/+$/, '');
}

export function assertOutboundConfirmed({ confirmOutbound, provider }) {
  if (confirmOutbound !== true) throw coded('OUTBOUND_CONSENT_REQUIRED', `首次外发必须明确确认（provider=${provider ?? 'unknown'}，含 anonymous）`);
}

/** Read a fetch body with a hard byte cap; abort over the cap. */
export async function readJsonCapped(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw coded('RESPONSE_TOO_LARGE', `响应超过 ${maxBytes} 字节上限`);
    return JSON.parse(text);
  }
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw coded('RESPONSE_TOO_LARGE', `响应超过 ${maxBytes} 字节上限`);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Host-process plan store: clients only ever see an opaque plan id. */
export function createHostPlanStore() {
  const plans = new Map();
  const confirmed = new Set();
  return {
    put(plan) {
      const id = `plan_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
      plans.set(id, Object.freeze({ ...plan }));
      return id;
    },
    confirm(id) {
      if (!plans.has(id)) throw coded('UNKNOWN_PLAN', '计划不存在');
      confirmed.add(id);
    },
    get(id) {
      if (!plans.has(id)) throw coded('UNKNOWN_PLAN', '计划不存在或已失效');
      if (!confirmed.has(id)) throw coded('CONFIRM_REQUIRED', '计划尚未确认');
      return plans.get(id);
    },
    discard(id) { plans.delete(id); confirmed.delete(id); },
  };
}

/** Minimal token guard for the DSH provider path (full tokenizer stays in backend/ai). */
export function createHostGuard() {
  const RULES = [
    /%(\d+\$)?[sdf]|%%/gy, /\$\{[^}\n]+\}|\{\{[^}\n]+\}\}/gy,
    /\{\d+(?:,\s*[a-z]+)?\}|\{[A-Za-z_][\w]*\}/gy, /[§&][0-9a-fk-orx]/giy,
    /<\/?[A-Za-z][\w:-]*(?::[^<>\n]+)?>/gy, /(?:~|\.{1,2})?\/[^\s"'`<>|]+/gy,
  ];
  const SENT = (i) => `⟦T${i}⟧`;
  return {
    mask(text) {
      let out = ''; let cursor = 0; const tokens = [];
      let i = 0;
      while (i < text.length) {
        let hit = null;
        for (const rule of RULES) {
          rule.lastIndex = i;
          const m = rule.exec(text);
          if (m && m.index === i && m[0].length) { hit = { start: i, end: i + m[0].length, text: m[0] }; break; }
        }
        if (hit) {
          out += text.slice(cursor, hit.start) + SENT(tokens.length);
          tokens.push(hit.text);
          cursor = hit.end; i = hit.end;
        } else i++;
      }
      return { masked: out + text.slice(cursor), tokens };
    },
    unmask(translated, tokens) {
      const seen = new Set(); let bad = null; let out = ''; let cursor = 0;
      const re = /⟦T(\d+)⟧/g; let m;
      while ((m = re.exec(translated)) !== null) {
        const index = Number(m[1]);
        if (tokens[index] === undefined) { bad = `sentinel-out-of-range:${index}`; break; }
        if (seen.has(index)) { bad = `sentinel-duplicated:${index}`; break; }
        seen.add(index); out += translated.slice(cursor, m.index) + tokens[index]; cursor = m.index + m[0].length;
      }
      if (bad) return { ok: false, reason: bad };
      for (let i = 0; i < tokens.length; i++) if (!seen.has(i)) return { ok: false, reason: `sentinel-missing:${i}` };
      return { ok: true, text: out + translated.slice(cursor) };
    },
    redact(text) {
      let value = String(text); const counts = {};
      const apply = (kind, re) => { re.lastIndex = 0; if (!re.test(value)) return; re.lastIndex = 0; value = value.replace(re, `<REDACTED:${kind}>`); counts[kind] = 1; };
      apply('EMAIL', /[\w.+-]+@[\w-]+\.[\w.-]+/g);
      apply('IP', /\b(?:\d{1,3}\.){3}\d{1,3}\b/g);
      apply('API_KEY', /\bsk-[A-Za-z0-9_-]{8,}\b/g);
      apply('JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g);
      return { value, counts };
    },
    checkBudget(text) { if (text.length > 8000) throw coded('BUDGET_EXCEEDED', '单段文本超过 8000 字符预算'); },
  };
}
