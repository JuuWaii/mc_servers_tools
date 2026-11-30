/**
 * Instance-scoped translation plans and diff apply/rollback (R7 + R10/R11).
 * Every operation requires an explicit instanceId and passes authorization and a
 * path sandbox before any read or write; no implicit "current instance" fallback.
 */
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { constants as FS } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { AiError } from './budget.js';
import { translateProtected } from './tokens.js';
import { redactString, scanInjection } from './redact.js';
import { cacheKey, sha256 } from './cache.js';
import { assertStructuredFileChange, assertTranslationFilePath, assertTranslationFileType, translateStructuredFile } from './structured-file.js';
import { CONFIG_MASK } from '../../runtime/config-structured-text.js';

const INSTANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const AI_DIR = '.mc/ai';
const POLICY_LEAVES = ['eula.txt', 'ops.json', 'whitelist.json', 'banned-ips.json', 'banned-players.json', 'usercache.json'];
const SENSITIVE_KEY = /(token|password|passwd|secret|api[_-]?key|authorization|bearer|cookie|session[_-]?key)/i;

function sensitivePath(path) { return path.some((part) => SENSITIVE_KEY.test(String(part))); }
/** Supported plan-file byte ceiling; bounded private read + rollback memory. */
export const MAX_PLAN_FILE_BYTES = 1024 * 1024;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function hashBytes(buffer) { return createHash('sha256').update(buffer).digest('hex'); }

export function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

/** Structural signature used for the schema roundtrip check (keys, order, types). */
export function schemaSignature(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array<${value.map(schemaSignature).join(',')}>`;
  if (typeof value === 'object') return `object{${Object.entries(value).map(([k, v]) => `${k}:${schemaSignature(v)}`).join(',')}}`;
  return typeof value;
}

export function assertInstanceId(instanceId) {
  if (typeof instanceId !== 'string' || !INSTANCE_ID_RE.test(instanceId)) {
    throw new AiError('INSTANCE_REQUIRED', '必须显式提供合法的 instanceId');
  }
  return instanceId;
}

/** Default authorization denies everything; the backend injects a real ACL check. */
export function denyAll({ instanceId, action, path }) {
  throw new AiError('FORBIDDEN', '未授权的实例操作', { instanceId, action, path });
}

function assertAuthorized(authorize, request) {
  const result = authorize ? authorize(request) : denyAll(request);
  if (result !== true) throw new AiError('FORBIDDEN', '实例/路径未授权', { ...request });
}

/** Reject symlinks on every existing path segment from root to target. */
export function assertNoSymlinkPath(root, target) {
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new AiError('PATH_ESCAPE', '路径越出实例根目录');
  let cursor = root;
  for (const segment of rel.split(sep)) {
    if (segment === '') continue;
    cursor = join(cursor, segment);
    if (!existsSync(cursor)) break;
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) throw new AiError('SYMLINK_ESCAPE', '路径包含符号链接，拒绝读写', { segment });
  }
  const real = realpathSync(target);
  pathInsideRoot(root, real);
  return target;
}

/**
 * Bounded private read through one dedicated nofollow fd. Rejects symlink path
 * components, non-regular/FIFO targets, hardlinks (nlink != 1), files above the
 * supported plan ceiling, and invalid UTF-8 (so rollback can restore exact bytes).
 * Residual: a same-UID process with directory write permission can still swap a
 * parent component between lstat and open/rename; callers use single-owner CAS
 * and must not claim a distributed directory-race guarantee.
 */
export function readSafePlanFile(root, target, maxBytes = MAX_PLAN_FILE_BYTES) {
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new AiError('FILE_LIMIT', '文件大小上限无效');
  pathInsideRoot(root, target);
  assertNoSymlinkPath(root, target);
  let fd;
  try {
    fd = openSync(target, FS.O_RDONLY | (FS.O_NOFOLLOW ?? 0) | (FS.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error?.code === 'ELOOP') throw new AiError('SYMLINK_ESCAPE', '路径包含符号链接，拒绝读写');
    if (error?.code === 'ENOENT') throw new AiError('NOT_A_FILE', '目标文件不存在');
    if (error?.code === 'ENXIO' || error?.code === 'EOPNOTSUPP') throw new AiError('NOT_A_FILE', '目标不是普通文件');
    throw new AiError('FILE_OPEN_FAILED', '无法安全打开目标文件');
  }
  try {
    const before = fstatSync(fd);
    if (!before.isFile()) throw new AiError('NOT_A_FILE', '目标不是普通文件');
    if (before.nlink !== 1) throw new AiError('HARDLINK_REJECTED', '目标文件存在硬链接，拒绝读写');
    for (const leaf of POLICY_LEAVES) {
      const entry = lstatSync(join(root, leaf), { throwIfNoEntry: false });
      if (!entry?.isSymbolicLink()) continue;
      const alias = statSync(join(root, leaf), { throwIfNoEntry: false });
      if (alias?.dev === before.dev && alias.ino === before.ino) {
        throw new AiError('UNSUPPORTED_PATH', '配置文件不能别名到权限或协议文件');
      }
    }
    if (before.size > maxBytes) throw new AiError('FILE_TOO_LARGE', '文件超过支持的计划大小上限');
    // Bound growth: read into max+1 and stop; never readFileSync(fd) after fstat.
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const n = readSync(fd, buffer, total, maxBytes + 1 - total, total);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) throw new AiError('FILE_TOO_LARGE', '文件超过支持的计划大小上限');
    const bytes = buffer.subarray(0, total);
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
      throw new AiError('BOM_REJECTED', '文件包含 BOM，拒绝翻译以保证回退 exact bytes');
    }
    const after = fstatSync(fd);
    if (!after.isFile() || after.nlink !== 1 || after.size !== total || after.mtimeMs !== before.mtimeMs) {
      throw new AiError('FILE_RACE', '目标文件在读取期间发生变化');
    }
    let text;
    try { text = UTF8.decode(bytes); } catch { throw new AiError('INVALID_UTF8', '文件不是合法 UTF-8，拒绝翻译'); }
    return { fd, buffer: Buffer.from(bytes), text, digest: hashBytes(bytes), size: total, stat: after };
  } catch (error) {
    try { closeSync(fd); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * Atomic owned-sibling write: create O_EXCL temp, fsync, synchronously revalidate
 * the currently named target against the private read (dev/ino/size/mtime, no
 * symlink, nlink=1), rename, fsync dir, final stat check. This restores the
 * crash-safe rename semantics. It does NOT claim atomicity against a concurrent
 * same-UID editor that wins between lstat and rename.
 */
export function writeSafeAtomic(root, target, buffer, expectedStat) {
  pathInsideRoot(root, target);
  assertNoSymlinkPath(root, target);
  const dir = dirname(target);
  const tmp = join(dir, `.mc-ai-${randomBytes(12).toString('hex')}.tmp`);
  let fd;
  let tmpStat;
  try {
    fd = openSync(tmp, FS.O_CREAT | FS.O_EXCL | FS.O_WRONLY | (FS.O_NOFOLLOW ?? 0), 0o600);
    let offset = 0;
    while (offset < buffer.length) {
      const n = writeSync(fd, buffer, offset, buffer.length - offset, offset);
      if (n <= 0) throw new AiError('FILE_WRITE_FAILED', '文件写入失败');
      offset += n;
    }
    fsyncSync(fd);
    tmpStat = fstatSync(fd);
    if (!tmpStat.isFile() || tmpStat.nlink !== 1 || tmpStat.size !== buffer.length) throw new AiError('FILE_WRITE_FAILED', '文件写入状态异常');
    closeSync(fd); fd = undefined;
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
  try {
    // Synchronous revalidation immediately before rename; no await here.
    assertNoSymlinkPath(root, target);
    const current = lstatSync(target);
    if (current.isSymbolicLink() || !current.isFile() || current.nlink !== 1
      || current.dev !== expectedStat.dev || current.ino !== expectedStat.ino
      || current.size !== expectedStat.size || current.mtimeMs !== expectedStat.mtimeMs) {
      throw new AiError('FILE_RACE', '目标文件在写入前已变化');
    }
    renameSync(tmp, target);
    const finalStat = lstatSync(target);
    if (finalStat.isSymbolicLink() || !finalStat.isFile() || finalStat.nlink !== 1
      || finalStat.dev !== tmpStat.dev || finalStat.ino !== tmpStat.ino || finalStat.size !== buffer.length) {
      throw new AiError('FILE_RACE', '文件重命名后状态异常');
    }
    const dfd = openSync(dir, FS.O_RDONLY);
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
    return hashBytes(buffer);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}


/** Create/validate one existing-safe directory at a time under the root; no recursive mkdir before a symlink check. */
function ensureSafeDir(root, relativeDir) {
  const parts = relativeDir.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..' || part.includes('\\') || part.includes('/'))) {
    throw new AiError('PATH_ESCAPE', '备份目录路径不合法');
  }
  let cursor = root;
  for (const part of parts) {
    cursor = join(cursor, part);
    let st;
    try { st = lstatSync(cursor); }
    catch (error) {
      if (error?.code !== 'ENOENT') throw new AiError('BACKUP_DIR_FAILED', '备份目录不可用');
      try { mkdirSync(cursor, { mode: 0o700 }); } catch (createError) {
        if (createError?.code !== 'EEXIST') throw new AiError('BACKUP_DIR_FAILED', '备份目录不可用');
      }
      st = lstatSync(cursor);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new AiError('SYMLINK_ESCAPE', '备份目录包含符号链接或非目录', { relativeDir });
    pathInsideRoot(root, realpathSync(cursor));
  }
  return join(root, ...parts);
}

export function pathInsideRoot(root, candidate) {
  const rel = relative(root, candidate);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new AiError('PATH_ESCAPE', '路径越出实例根目录', { relative: rel });
  }
  return candidate;
}

/** Walk JSON leaves; only string values are translatable, keys/types are never sent. */
export function collectStringLeaves(value, path = [], out = []) {
  if (typeof value === 'string') {
    if (!sensitivePath(path)) out.push({ path, value });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => collectStringLeaves(item, [...path, index], out));
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) collectStringLeaves(child, [...path, key], out);
  }
  return out;
}

function getAt(root, path) {
  let node = root;
  for (const part of path) node = node[part];
  return node;
}

function setAt(root, path, value) {
  let node = root;
  for (let i = 0; i < path.length - 1; i++) node = node[path[i]];
  node[path[path.length - 1]] = value;
}

function sameShape(a, b) {
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    return a.every((item, index) => sameShape(item, b[index]));
  }
  if (a && typeof a === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
    return ka.every((k) => sameShape(a[k], b[k]));
  }
  return true;
}

/**
 * Build a translation plan for one file without touching disk.
 * @param {object} spec
 * @param {string} spec.instanceId
 * @param {string} spec.relPath       path relative to the instance root
 * @param {string} spec.type         'json' | 'text' | 'properties' | 'yaml' | 'toml'
 * @param {string} spec.content
 * @param {string} spec.targetLang
 * @param {string} [spec.provider]
 * @param {string} [spec.model]
 * @param {(masked:string)=>Promise<string>} spec.translator
 * @param {object} [spec.cache]
 * @param {boolean} [spec.redactOutbound=true]
 * @param {number} [spec.maxCharsPerSegment=4000]
 */
export async function planFile(spec) {
  const {
    instanceId, relPath, type = 'text', content, targetLang, provider = '', model = '', translator,
    cache, redactOutbound = true, maxCharsPerSegment = 4000,
  } = spec;
  assertInstanceId(instanceId);
  assertTranslationFileType(type);
  if (!relPath || isAbsolute(relPath) || relPath.split('/').includes('..')) {
    throw new AiError('INVALID_PATH', '文件路径必须是实例内相对路径');
  }
  assertTranslationFilePath(type, relPath);
  if (typeof translator !== 'function') throw new AiError('MISSING_TRANSLATOR', '缺少翻译函数');

  const baseHash = sha256(content);
  const segments = [];
  let outboundChars = 0;
  let outputContent = content;
  let redactionCounts = {};
  let injectionSuspected = false;

  const translateOne = async (source, { namespace, redactSource = source, translate = translateProtected } = {}) => {
    if (scanInjection(redactSource)) injectionSuspected = true;
    if (redactOutbound || namespace) {
      const r = redactString(redactSource);
      if (Object.keys(r.counts).length > 0) {
        for (const [k, v] of Object.entries(r.counts)) redactionCounts[k] = (redactionCounts[k] ?? 0) + v;
        // Fail closed: a value carrying a credential/IP/secret is never sent; keep original bytes.
        return { text: source, skipped: true, sensitive: true };
      }
    }
    const key = cacheKey({ source, targetLang, provider, model, tokenPolicyVersion: namespace ?? 1 });
    if (cache) {
      const hit = cache.get(key);
      if (hit) return { text: hit.text, cached: true };
    }
    if (source.length > maxCharsPerSegment) {
      throw new AiError('SEGMENT_TOO_LARGE', '单段文本超过上限，需先分批', { length: source.length });
    }
    outboundChars += source.length;
    const result = await translate(source, translator);
    if (!result.ok) throw new AiError('TOKEN_INTEGRITY', `翻译破坏受保护 token：${result.reason}`);
    if (cache) cache.put(key, result.text, { targetLang, provider, model, tokens: result.tokens ?? 0 });
    return { text: result.text, cached: false };
  };

  const describe = (keyPath, source, translated) => ({
    keyPath,
    original: translated.sensitive ? CONFIG_MASK : source,
    translated: translated.sensitive ? CONFIG_MASK : translated.text,
    cached: translated.cached, sensitive: translated.sensitive === true,
  });

  if (type === 'json') {
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new AiError('INVALID_JSON', '配置不是合法 JSON');
    }
    if (typeof parsed === 'string') {
      const only = await translateOne(parsed);
      segments.push(describe('', parsed, only));
      outputContent = JSON.stringify(only.text) + (content.endsWith('\n') ? '\n' : '');
    }
    const leaves = typeof parsed === 'string' ? [] : collectStringLeaves(parsed);
    const updated = JSON.parse(content);
    for (const leaf of leaves) {
      if (leaf.value.trim() === '') continue;
      const translated = await translateOne(leaf.value);
      setAt(updated, leaf.path, translated.text);
      segments.push(describe(leaf.path.join('.'), leaf.value, translated));
    }
    if (!sameShape(parsed, updated)) throw new AiError('SCHEMA_VIOLATION', '翻译结果改变了键/类型结构');
    const beforeSignature = schemaSignature(parsed);
    outputContent = JSON.stringify(updated, null, 2) + (content.endsWith('\n') ? '\n' : '');
    // Roundtrip: the serialized output must parse back to the same schema and types.
    let roundtrip;
    try {
      roundtrip = JSON.parse(outputContent);
    } catch {
      throw new AiError('SCHEMA_VIOLATION', '序列化结果无法重新解析');
    }
    if (!sameShape(parsed, roundtrip) || schemaSignature(roundtrip) !== beforeSignature) {
      throw new AiError('SCHEMA_VIOLATION', '序列化 roundtrip 改变了键顺序/类型');
    }
  } else if (type === 'text') {
    const translated = await translateOne(content);
    segments.push(describe('', content, translated));
    outputContent = translated.text;
  } else {
    const result = await translateStructuredFile(content, type, relPath, translateOne);
    segments.push(...result.segments);
    outputContent = result.outputContent;
  }

  if (Buffer.byteLength(outputContent, 'utf8') > MAX_PLAN_FILE_BYTES) {
    throw new AiError('FILE_TOO_LARGE', '翻译结果超过可安全读取与撤销的文件大小上限');
  }
  if (outputContent.startsWith('\uFEFF')) {
    throw new AiError('BOM_REJECTED', '翻译结果包含 BOM，拒绝写入不可撤销的内容');
  }
  const afterHash = sha256(outputContent);
  const plan = {
    instanceId, relPath, type, targetLang, provider, model,
    baseHash, afterHash,
    outputHash: afterHash,
    schemaSignature: type === 'json' ? schemaSignature(JSON.parse(outputContent)) : type,
    segments,
    outputContent,
    rollbackBytes: Buffer.byteLength(content, 'utf8') + Buffer.byteLength(outputContent, 'utf8'),
    outbound: { chars: outboundChars, redactionCounts, injectionSuspected },
    changed: afterHash !== baseHash,
    createdAtMs: Date.now(),
  };
  return deepFreeze(plan);
}

/**
 * Apply a plan under one instance root: authorization + path sandbox + base-hash
 * conflict check + backup + atomic replace. Returns a rollback handle.
 */
export function createPlanStore() {
  const plans = new Map();
  const confirmed = new Set();
  return {
    put(plan) {
      const id = `plan_${randomBytes(12).toString('hex')}`;
      plans.set(id, deepFreeze(plan));
      return id;
    },
    confirm(id) {
      if (!plans.has(id)) throw new AiError('UNKNOWN_PLAN', '计划不存在');
      confirmed.add(id);
    },
    get(id) {
      const plan = plans.get(id);
      if (!plan) throw new AiError('UNKNOWN_PLAN', '计划不存在或已失效');
      if (!confirmed.has(id)) throw new AiError('CONFIRM_REQUIRED', '计划尚未由用户确认，不能写入');
      return plan;
    },
    delete(id) {
      confirmed.delete(id);
      return plans.delete(id);
    },
  };
}

export async function applyPlan({ planId, store, resolveRoot, authorize, expectedRoot = null }) {
  const plan = store?.get?.(planId);
  if (!plan) throw new AiError('UNKNOWN_PLAN', '必须由 server planStore 提供 planId');
  if (typeof resolveRoot !== 'function') {
    throw new AiError('INSTANCE_RESOLVER_REQUIRED', '必须以 server resolveRoot(instanceId) 解析实例根，不接受调用方传入 root');
  }
  const declaredRoot = resolveRoot(plan.instanceId);
  if (typeof declaredRoot !== 'string') throw new AiError('INSTANCE_MISMATCH', 'resolveRoot 未返回该实例的根目录');
  assertInstanceId(plan.instanceId);
  const root = realpathSync(declaredRoot);
  const target = resolve(root, plan.relPath);
  assertNoSymlinkPath(root, target);
  const allowed = await authorize?.({ instanceId: plan.instanceId, action: 'ai.write', path: target });
  if (allowed !== true) throw new AiError('FORBIDDEN', '实例/路径未授权', { instanceId: plan.instanceId, action: 'ai.write', path: target });
  if (!Object.isFrozen(plan)) throw new AiError('PLAN_MUTABLE', '翻译计划必须是不可变对象');
  if (sha256(plan.outputContent) !== plan.outputHash) throw new AiError('PLAN_TAMPERED', '翻译计划内容与 hash 不一致');
  if (plan.type === 'json' && schemaSignature(JSON.parse(plan.outputContent)) !== plan.schemaSignature) {
    throw new AiError('SCHEMA_VIOLATION', '翻译计划 schema 签名不一致');
  }
  assertTranslationFilePath(plan.type, plan.relPath);

  // Authorization is the only await. The private nofollow read, CAS compare,
  // backup, and write are then synchronous on one dedicated fd; no promise gap.
  const currentRoot = realpathSync(resolveRoot(plan.instanceId));
  if (currentRoot !== root) throw new AiError('INSTANCE_MISMATCH', '授权后实例根已变化');
  if (expectedRoot) {
    const nowStat = statSync(currentRoot);
    if (expectedRoot.root !== currentRoot || expectedRoot.dev !== nowStat.dev || expectedRoot.ino !== nowStat.ino) {
      throw new AiError('INSTANCE_MISMATCH', '授权后实例根身份已变化');
    }
  }
  const safe = readSafePlanFile(root, target);
  try {
    if (safe.digest !== plan.baseHash) {
      throw new AiError('CONFLICT', '文件在生成计划后已变化，拒绝覆盖', { relPath: plan.relPath });
    }
    if (plan.type !== 'json' && plan.type !== 'text') {
      assertStructuredFileChange(safe.text, plan.outputContent, plan.type, plan.relPath);
      if (plan.outputHash === safe.digest) throw new AiError('NO_CHANGES', '计划中没有可写入的译文');
    }
    const runId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const backupDir = ensureSafeDir(root, `${AI_DIR}/backups/${runId}`);
    const backupPath = join(backupDir, plan.relPath.replace(/[\\/]/g, '__'));
    writeFileSync(backupPath, safe.buffer, { flag: 'wx', mode: 0o600 });
    const outputBuffer = Buffer.from(plan.outputContent, 'utf8');
    const afterHash = writeSafeAtomic(root, target, outputBuffer, safe.stat);
    const instanceId = plan.instanceId;
    const relPath = plan.relPath;
    const originalBuffer = safe.buffer;
    const appliedRoot = statSync(root);
    const rootStillMatches = () => {
      const now = realpathSync(resolveRoot(instanceId));
      const current = statSync(now);
      return now === root && current.dev === appliedRoot.dev && current.ino === appliedRoot.ino;
    };
    return {
      runId,
      root,
      instanceId,
      relPath,
      backupPath,
      beforeHash: plan.baseHash,
      afterHash,
      rollbackBytes: plan.rollbackBytes ?? originalBuffer.length + outputBuffer.length,
      // Narrow capture: no full plan/segments/translated tree is retained. The
      // caller may pass a fresh authorize callback so route-level reauthorization
      // is not bypassed by the callback captured at apply time.
      async rollback({ authorize: authorizeOverride } = {}) {
        if (!rootStillMatches()) throw new AiError('INSTANCE_MISMATCH', '回退时实例根与计划不一致');
        const check = typeof authorizeOverride === 'function' ? authorizeOverride : authorize;
        const allowedRollback = await check?.({ instanceId, action: 'ai.rollback', path: target });
        if (allowedRollback !== true) throw new AiError('FORBIDDEN', '回退未授权', { instanceId, action: 'ai.rollback', path: target });
        // Recheck root and current bytes through the same nofollow/CAS helper
        // AFTER the await, immediately before the synchronous write.
        if (!rootStillMatches()) throw new AiError('INSTANCE_MISMATCH', '回退授权后实例根已变化');
        const current = readSafePlanFile(root, target);
        try {
          if (current.digest !== this.afterHash) {
            throw new AiError('ROLLBACK_CONFLICT', '文件在翻译后被修改，拒绝回退覆盖', { relPath });
          }
          const restoredHash = writeSafeAtomic(root, target, originalBuffer, current.stat);
          return { relPath, restoredHash };
        } finally { closeSync(current.fd); }
      },
    };
  } finally {
    try { closeSync(safe.fd); } catch { /* already closed on error path */ }
  }
}

/** Hash every file under an instance root (relative path -> sha256), read-only. */
export function hashInstanceFiles(instanceRoot, relPaths) {
  const root = realpathSync(instanceRoot);
  const out = {};
  for (const rel of relPaths) {
    const abs = resolve(root, rel);
    assertNoSymlinkPath(root, abs);
    out[rel] = existsSync(abs) ? sha256(readFileSync(abs, 'utf8')) : null;
  }
  return out;
}

/** Directory/file metadata must be a regular file before applying. */
export function assertRegularFile(path) {
  const st = statSync(path);
  if (!st.isFile()) throw new AiError('NOT_A_FILE', '目标不是普通文件', { path: dirname(path) });
  return st;
}
