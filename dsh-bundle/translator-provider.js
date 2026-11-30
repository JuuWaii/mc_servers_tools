/**
 * DSH 正式 translator 的 R7 传输 provider（纯文本传输层）。
 *
 * 外层（backend/ai）负责：token 保护/脱敏/预算/缓存/确认；本文件只做
 * “已保护文本 → ctx.translator.resolve/translate → 已保护译文” 的适配。
 * - 首次外发确认：所有路由（含 anonymous google/bing）都必须 confirmOutbound===true，
 *   默认拒绝任何自动外发；无确认时不会调用 translator.resolve/translate。
 * - paid 路由（deepseek-account / deepseek-official）另需 confirmPaid + sessionId；
 *   账户 token 由 DSH 在 ctx.translator 内部使用，本文件不读取任何 token。
 * - 不调用 ctx.cotTranslation（推理展示翻译，用途不同）。
 */

const ANONYMOUS = new Set(['google', 'bing']);
const PAID = new Set(['deepseek-account', 'deepseek-official']);

export class ProviderError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.details = details;
  }
}

/**
 * @param {object} options
 * @param {object} options.translator  ctx.translator (Host service)
 * @param {object} options.guard       { mask(text), unmask(text,tokens), redact(text), checkBudget(text) }
 */
export function createDshTranslatorTransport({ translator, guard }) {
  if (!translator || typeof translator.translate !== 'function') {
    throw new ProviderError('TRANSLATOR_UNAVAILABLE', 'DSH translator 服务不可用');
  }
  if (!guard || typeof guard.mask !== 'function' || typeof guard.unmask !== 'function') {
    throw new ProviderError('MISSING_GUARD', '缺少 token 保护外层');
  }

  async function availableProviders(signal) {
    const providers = await translator.availableProviders(signal);
    return providers
      .filter((provider) => ANONYMOUS.has(provider) || PAID.has(provider))
      .map((provider) => ({ provider, paid: PAID.has(provider) }));
  }

  /**
   * Translate one source string through DSH translator.
   * @returns {Promise<{ok:true,text:string,provider:string,via:'dsh',maskedChars:number}>}
   */
  async function translate(source, { targetLang, provider = 'bing', sessionId, confirmOutbound = false, confirmPaid = false, signal } = {}) {
    if (typeof source !== 'string' || source.length === 0) throw new ProviderError('BAD_INPUT', '待翻译文本为空');
    if (confirmOutbound !== true) {
      throw new ProviderError('OUTBOUND_CONSENT_REQUIRED', '首次外发必须由用户明确确认（confirmOutbound=true），包括 anonymous 路由');
    }
    if (!ANONYMOUS.has(provider) && !PAID.has(provider)) {
      throw new ProviderError('UNSUPPORTED_PROVIDER', `不支持的 DSH translator 路由：${provider}`);
    }
    if (PAID.has(provider)) {
      if (confirmPaid !== true) {
        throw new ProviderError('PAID_CONSENT_REQUIRED', '付费翻译路由需要用户明确同意（confirmPaid=true）');
      }
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throw new ProviderError('PAID_SESSION_REQUIRED', '付费翻译路由需要 sessionId 记录授权');
      }
    }
    guard.checkBudget?.(source);

    const { masked, tokens } = guard.mask(source);
    const redacted = guard.redact ? guard.redact(masked) : { value: masked, counts: {} };
    const text = redacted.value;

    let spec;
    try {
      spec = translator.resolve({
        text,
        targetLanguage: targetLang,
        ...(PAID.has(provider) ? { provider, sessionId } : { provider }),
      });
    } catch (error) {
      throw new ProviderError('TRANSLATOR_RESOLVE_FAILED', error?.message ?? 'translator.resolve 失败', { provider });
    }

    let translated;
    try {
      translated = await translator.translate(spec, signal);
    } catch (error) {
      if (signal?.aborted) throw new ProviderError('CANCELLED', 'DSH translator 调用已取消');
      throw new ProviderError('TRANSLATOR_FAILED', error?.message ?? 'DSH translator 调用失败', { provider });
    }

    const restored = guard.unmask(translated, tokens);
    if (!restored.ok) {
      throw new ProviderError('TOKEN_INTEGRITY', `DSH translator 破坏受保护 token：${restored.reason}`);
    }
    return { ok: true, text: restored.text, provider, via: 'dsh', maskedChars: text.length };
  }

  return { availableProviders, translate };
}
