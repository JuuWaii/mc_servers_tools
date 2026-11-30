/** 服务端只读校验的 overlay：从实例根受控路径读真实文件，校验 key/type 与 hash；持久化并可失效。 */
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
import { sha256 } from './src/cache.js';
import { AiError } from './src/budget.js';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PER_INSTANCE = 2000;
const MAX_BYTES = 512 * 1024;

function safePath(keyPath) {
  const parts = String(keyPath ?? '').split('.');
  if (parts.some((p) => p.length === 0 || FORBIDDEN_KEYS.has(p))) throw new AiError('BAD_KEY_PATH', 'keyPath 非法或含原型污染键');
  return parts;
}
function getAt(node, path) {
  let cur = node;
  for (const p of path) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, p)) return undefined;
    cur = cur[p];
  }
  return cur;
}
function keyType(value) { if (value === null) return 'null'; if (Array.isArray(value)) return 'array'; return typeof value; }

export function createOverlayService({ resolveRoot, dir }) {
  if (typeof resolveRoot !== 'function') throw new AiError('MISSING_RESOLVER', '缺少实例根目录解析（服务端受控路径）');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (lstatSync(dir).isSymbolicLink()) throw new AiError('UNSAFE_STORE_DIR', 'overlay 目录不得是符号链接');
  const file = join(dir, 'overlay.json');
  let records = new Map();
  function persist() {
    const payload = { version: 1, records: [...records.values()] };
    const tmp = join(dir, `.overlay-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeSync(fd, JSON.stringify(payload)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
    try { const dfd = openSync(dir, 'r'); try { fsyncSync(dfd); } finally { closeSync(dfd); } } catch { /* dir fsync best effort */ }
  }
  try { if (existsSync(file)) { const raw = JSON.parse(readFileSync(file, 'utf8')); records = new Map((raw.records ?? []).map((r) => [`${r.instanceId}\u0000${r.relPath}\u0000${r.keyPath}`, r])); } } catch { /* regenerate */ }

  function rootOf(instanceId) {
    if (typeof instanceId !== 'string' || !ID_RE.test(instanceId)) throw new AiError('INSTANCE_REQUIRED', '缺少合法 instanceId');
    const root = resolveRoot(instanceId);
    if (typeof root !== 'string') throw new AiError('UNKNOWN_INSTANCE', '实例根未注册');
    return realpathSync(root);
  }
  function readFileEntry(instanceId, relPath) {
    const root = rootOf(instanceId);
    if (typeof relPath !== 'string' || isAbsolute(relPath) || relPath.split('/').includes('..')) throw new AiError('INVALID_PATH', '必须是实例内相对路径');
    const target = resolve(root, relPath);
    const rel = relative(root, target);
    if (rel.startsWith('..') || rel === '') throw new AiError('PATH_ESCAPE', '路径越出实例根');
    const real = realpathSync(target);
    if (real !== target && !real.startsWith(root + '/')) throw new AiError('PATH_ESCAPE', '目标 realpath 越界');
    const text = readFileSync(target, 'utf8');
    let parsed; try { parsed = JSON.parse(text); } catch { throw new AiError('INVALID_JSON', '目标不是 JSON'); }
    return { target, text, parsed, fileHash: sha256(text), root };
  }
  function globalBytes() { let n = 0; for (const r of records.values()) n += Buffer.byteLength(r.translated) + Buffer.byteLength(r.relPath); return n; }
  function instanceCount(instanceId) { let n = 0; for (const r of records.values()) if (r.instanceId === instanceId) n++; return n; }

  return {
    put({ instanceId, relPath, keyPath, translated }) {
      const { parsed, fileHash } = readFileEntry(instanceId, relPath);
      const path = safePath(keyPath);
      const value = getAt(parsed, path);
      if (value === undefined) throw new AiError('KEY_NOT_FOUND', 'keyPath 在真实文件中不存在');
      if (typeof value !== 'string') throw new AiError('KEY_NOT_STRING', 'overlay 只覆盖字符串叶子');
      if (typeof translated !== 'string' || translated.length === 0) throw new AiError('BAD_TRANSLATION', 'translated 不能为空');
      if (instanceCount(instanceId) >= PER_INSTANCE) throw new AiError('OVERLAY_BUDGET_EXCEEDED', '实例条目上限');
      if (globalBytes() + Buffer.byteLength(translated) > MAX_BYTES) throw new AiError('OVERLAY_BUDGET_EXCEEDED', '全局字节预算超限');
      const record = Object.freeze({ instanceId, relPath, keyPath, original: value, translated, type: keyType(value), fileHash, createdAtMs: Date.now() });
      records.set(`${instanceId}\u0000${relPath}\u0000${keyPath}`, record);
      persist();
      return record;
    },
    /** GET only returns entries valid against the CURRENT real file hash. */
    list(instanceId, relPath) {
      const out = [];
      for (const r of records.values()) {
        if (r.instanceId !== instanceId) continue;
        if (relPath && r.relPath !== relPath) continue;
        try {
          const { fileHash } = readFileEntry(instanceId, r.relPath);
          if (fileHash === r.fileHash) out.push(r);
        } catch { /* invalidated */ }
      }
      return out;
    },
    stats() { return { entries: records.size, bytes: globalBytes() }; },
  };
}
