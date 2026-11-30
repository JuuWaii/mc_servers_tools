/** JSON overlay store: never writes target files; verifies original hash exactly. */
import { sha256 } from './src/cache.js';
import { AiError } from './src/budget.js';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_ENTRIES = 5000;

export function createOverlayStore() {
  const entries = new Map();
  const keyOf = (entry) => `${entry.instanceId}\u0000${entry.fileHash}\u0000${entry.keyPath}`;
  return {
    put(entry) {
      const { instanceId, fileHash, keyPath, original, translated, type = 'string' } = entry ?? {};
      if (typeof instanceId !== 'string' || !ID_RE.test(instanceId)) throw new AiError('INSTANCE_REQUIRED', '缺少合法 instanceId');
      if (typeof fileHash !== 'string' || !/^[a-f0-9]{64}$/.test(fileHash)) throw new AiError('BAD_FILE_HASH', 'fileHash 必须是 sha256 hex');
      if (typeof keyPath !== 'string' || keyPath.length === 0) throw new AiError('BAD_KEY_PATH', 'keyPath 不能为空');
      if (typeof original !== 'string' || sha256(original) !== fileHash) throw new AiError('SOURCE_HASH_MISMATCH', '原文与 fileHash 不一致（overlay 只读原文件）');
      if (typeof translated !== 'string' || translated.length === 0) throw new AiError('BAD_TRANSLATION', 'translated 不能为空');
      if (!['string', 'number', 'boolean', 'enum'].includes(type)) throw new AiError('UNSUPPORTED_VALUE_TYPE', `overlay 只覆盖标量 UI 值：${type}`);
      if (entries.size >= MAX_ENTRIES && !entries.has(keyOf({ instanceId, fileHash, keyPath }))) throw new AiError('OVERLAY_BUDGET_EXCEEDED', 'overlay 条目达到上限');
      const record = Object.freeze({ instanceId, fileHash, keyPath, original, translated, type, createdAtMs: Date.now() });
      entries.set(keyOf(record), record);
      return record;
    },
    list(instanceId, fileHash) {
      if (typeof instanceId !== 'string' || !ID_RE.test(instanceId)) throw new AiError('INSTANCE_REQUIRED', '缺少合法 instanceId');
      return [...entries.values()].filter((e) => e.instanceId === instanceId && (!fileHash || e.fileHash === fileHash));
    },
    get(instanceId, fileHash, keyPath) { return entries.get(`${instanceId}\u0000${fileHash}\u0000${keyPath}`); },
    clear(instanceId) {
      for (const [key, entry] of entries) if (entry.instanceId === instanceId) entries.delete(key);
    },
    stats() { return { entries: entries.size }; },
  };
}
