const bridgeAdapters = new WeakSet();
const PROVIDERS = new Set(['bing', 'google']);
const MAX_RESPONSE_BYTES = 64 * 1024;
const BRIDGE_PATH = '/mc-tools/ai/dsh-bridge';

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

export function isDshBridgeTranslator(provider) {
  return bridgeAdapters.has(provider);
}

export function createDshBridgeTranslator({ origin, token }) {
  let target;
  try { target = new URL(origin); } catch { /* validated below */ }
  if (!target || target.protocol !== 'http:' || target.hostname !== '127.0.0.1' ||
      !target.port || target.pathname !== '/' || target.search || target.hash ||
      target.username || target.password) {
    throw error('AI_DSH_ORIGIN_INVALID', 'DSH bridge 必须使用明确端口的 IPv4 loopback HTTP origin');
  }
  if (typeof token !== 'string' || !/^[!-~]{16,512}$/.test(token)) {
    throw error('AI_DSH_TOKEN_INVALID', 'DSH bridge token 无效');
  }
  const endpoint = new URL(BRIDGE_PATH, target);
  const adapter = Object.freeze({
    resolve(request) {
      return request;
    },
    async translate({ text, targetLanguage, provider = 'bing' }, signal) {
      if (!PROVIDERS.has(provider)) throw error('UNSUPPORTED_PROVIDER', 'DSH bridge 只支持 bing 或 google');
      if (typeof text !== 'string' || !text || text.length > 8000) {
        throw error('AI_DSH_SOURCE_INVALID', 'DSH bridge 单段只支持 1 至 8000 字符');
      }
      let response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          redirect: 'error',
          signal,
          body: JSON.stringify({ maskedText: text, targetLang: targetLanguage, provider, confirmOutbound: true }),
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw error('AI_DSH_RESPONSE_INVALID', 'DSH bridge 拒绝翻译请求');
        }
        let size = 0;
        const chunks = [];
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) throw error('AI_DSH_RESPONSE_INVALID', 'DSH bridge 响应超过上限');
          chunks.push(chunk);
        }
        let result;
        try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* validated below */ }
        if (result?.ok !== true || typeof result.maskedText !== 'string' || !result.maskedText) {
          throw error('AI_DSH_RESPONSE_INVALID', 'DSH bridge 未返回有效译文');
        }
        return result.maskedText;
      } catch (cause) {
        if (signal?.aborted) throw error('CANCELLED', 'DSH bridge 翻译已取消或超时');
        if (cause?.code === 'AI_DSH_RESPONSE_INVALID') throw cause;
        throw error('AI_DSH_UNAVAILABLE', '无法连接本机 DSH bridge');
      }
    },
  });
  bridgeAdapters.add(adapter);
  return adapter;
}
