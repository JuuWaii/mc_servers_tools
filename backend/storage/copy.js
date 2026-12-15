// 文件复制：默认 portable 流式 copy（正确性路径）；APFS clone 只是可选加速。
// 重要（实测）：Node 的 fs.copyFile(COPYFILE_FICLONE) 在 macOS 上会静默退化为全量复制，
// COPYFILE_FICLONE_FORCE 直接 ENOSYS；因此 clone 只能受控调用系统 cp（绝对路径、参数数组、
// 无 shell、严格路径校验），失败/跨卷一律 fallback 到流式 copy。
import fs from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawnOwnedTask } from '../runtime/owned-task-processes.js';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { STORAGE_ERRORS } from './errors.js';
import { sameVolume, assertRealPathInside } from './paths.js';

export const DEFAULT_CHUNK_BYTES = 1024 * 1024;

/** 不跟随符号链接的目录扫描（bigint stat 拿 ns 级 mtime）。 */
export function scanTree(root) {
  const out = [];
  const walk = (absDir, relDir) => {
    const dir = fs.opendirSync(absDir);
    try {
      for (;;) {
        const ent = dir.readSync();
        if (!ent) break;
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        const abs = path.join(absDir, ent.name);
        const st = fs.lstatSync(abs, { bigint: true });
        const base = {
          rel,
          abs,
          size: Number(st.size),
          mode: Number(st.mode & 0o777n),
          mtimeNs: st.mtimeNs.toString(),
          ino: Number(st.ino),
          dev: Number(st.dev),
          nlink: Number(st.nlink),
        };
        if (st.isSymbolicLink()) {
          let target = null;
          try {
            target = fs.readlinkSync(abs);
          } catch {
            /* 忽略 */
          }
          out.push({ ...base, kind: 'symlink', target });
        } else if (st.isDirectory()) {
          out.push({ ...base, kind: 'dir', size: 0 });
          walk(abs, rel);
        } else if (st.isFile()) {
          out.push({ ...base, kind: 'file' });
        } else {
          out.push({ ...base, kind: 'other' });
        }
      }
    } finally {
      dir.closeSync();
    }
  };
  walk(root, '');
  return out;
}

const IGNORE_PATTERN_MAX = 32;

/** 校验 adapter 声明的临时文件白名单：只允许 basename 模式（不含路径/..）。 */
export function normalizeIgnorePatterns(patterns) {
  if (patterns == null) return [];
  if (!Array.isArray(patterns)) throw STORAGE_ERRORS.CONFIG_INVALID('transientFiles 必须是字符串数组');
  const out = [];
  for (const raw of patterns) {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 128) throw STORAGE_ERRORS.CONFIG_INVALID(`非法临时文件模式：${String(raw)}`);
    if (raw.includes('/') || raw.includes('\\') || raw.includes('..') || raw.startsWith('.')) {
      throw STORAGE_ERRORS.CONFIG_INVALID(`临时文件模式只能是 basename 且不能用 ..：${raw}`);
    }
    out.push(raw);
  }
  return [...new Set(out)].slice(0, IGNORE_PATTERN_MAX);
}

export function matchIgnorePattern(name, patterns) {
  for (const pattern of patterns) {
    if (pattern === name) return true;
    if (pattern.includes('*')) {
      const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
      if (re.test(name)) return true;
    }
  }
  return false;
}

function wrapVanished(error, pathValue) {
  if (error?.code !== 'ENOENT') return error;
  return STORAGE_ERRORS.SOURCE_VANISHED({ path: pathValue });
}

/**
 * 异步目录扫描。onVanished='fail'（默认）：任何条目/目录在扫描中消失 → STORAGE_SOURCE_VANISHED；
 * onVanished='ignore-collect'：仅用于配额预扫描这类 best-effort 场景，返回 vanished 列表但不作为一致性依据。
 * 即使 ignorePatterns 非空，也只忽略 adapter 明确声明且用户可见的白名单项，并记录 ignored。
 * @returns {Promise<{entries: any[], vanished: Array<{path:string,kind:string}>, ignored: Array<{path:string,reason:string}>}>}
 */
export async function scanTreeAsync(root, opts = {}) {
  const { signal, onVanished = 'fail', ignorePatterns = [], fsImpl = fsp } = opts;
  const patterns = normalizeIgnorePatterns(ignorePatterns);
  const out = [];
  const vanished = [];
  const ignored = [];
  const stack = [[root, '']];
  while (stack.length) {
    throwIfAborted(signal);
    const [absDir, relDir] = stack.pop();
    let dir;
    try {
      dir = await fsImpl.opendir(absDir);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        vanished.push({ path: relDir || '.', kind: 'dir' });
        if (onVanished === 'fail') throw wrapVanished(error, relDir || '.');
        continue;
      }
      throw error;
    }
    for await (const ent of dir) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(absDir, ent.name);
      let st;
      try {
        st = await fsImpl.lstat(abs, { bigint: true });
      } catch (error) {
        if (error?.code === 'ENOENT') {
          vanished.push({ path: rel, kind: 'file-or-dir' });
          if (matchIgnorePattern(ent.name, patterns)) {
            ignored.push({ path: rel, reason: 'adapter-declared-transient' });
            continue;
          }
          if (onVanished === 'fail') throw wrapVanished(error, rel);
          continue;
        }
        throw error;
      }
      const base = {
        rel,
        abs,
        size: Number(st.size),
        mode: Number(st.mode & 0o777n),
        mtimeNs: st.mtimeNs.toString(),
        ino: Number(st.ino),
        dev: Number(st.dev),
        nlink: Number(st.nlink),
      };
      if (st.isSymbolicLink()) {
        let target = null;
        try {
          target = await fsImpl.readlink(abs);
        } catch {
          /* 忽略 */
        }
        out.push({ ...base, kind: 'symlink', target });
      } else if (st.isDirectory()) {
        out.push({ ...base, kind: 'dir', size: 0 });
        stack.push([abs, rel]);
      } else if (st.isFile()) {
        out.push({ ...base, kind: 'file' });
      } else {
        out.push({ ...base, kind: 'other' });
      }
      if (out.length % 500 === 0) await new Promise((r) => setImmediate(r));
    }
  }
  return { entries: out, vanished, ignored };
}

/** 严格扫描（默认 fail-on-vanish）；供不需白名单的调用方使用。 */
export async function walkTreeAsync(root, { signal } = {}) {
  const result = await scanTreeAsync(root, { signal });
  return result.entries;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw STORAGE_ERRORS.CANCELLED({ reason: 'aborted' });
}

/** 单文件流式复制并同时计算 SHA-256（一次读盘，不整文件入内存）。 */
export async function copyFileStreaming(srcAbs, dstAbs, { algo = 'sha256', chunkBytes = DEFAULT_CHUNK_BYTES, signal } = {}) {
  throwIfAborted(signal);
  const hash = createHash(algo);
  let bytes = 0;
  // 先独占创建目标。创建失败时不进入清理分支，以免误删原有文件。
  const target = await fsp.open(dstAbs, 'wx', 0o600);
  let created;
  try {
    created = await target.stat({ bigint: true });
    const digest = new Transform({
      transform(chunk, _encoding, done) {
        hash.update(chunk);
        bytes += chunk.length;
        done(null, chunk);
      },
    });
    // 让 pipeline 统一管理背压、错误和中止，避免为每次 drain 留下一枚 error 监听器。
    await pipeline(
      fs.createReadStream(srcAbs, { highWaterMark: chunkBytes }),
      digest,
      target.createWriteStream(),
      signal ? { signal } : {},
    );
    throwIfAborted(signal);
    return { sha256: hash.digest('hex'), bytes };
  } catch (error) {
    await target.close().catch(() => {});
    try {
      const current = await fsp.lstat(dstAbs, { bigint: true });
      if (created?.dev === current.dev && created.ino === current.ino) await fsp.unlink(dstAbs);
    } catch {
      /* 目标已不存在或清理失败，保留原始错误。 */
    }
    throwIfAborted(signal);
    throw error;
  }
}

/**
 * portable 流式复制一棵目录 → 目标目录（目标必须不存在或为空目录）。
 * 返回逐文件清单（含 sha256），用于 manifest；符号链接只允许指向源内，否则拒绝。
 * @param {string} srcRoot
 * @param {string} dstRoot
 * @param {{algo?: string, chunkBytes?: number, signal?: AbortSignal, onProgress?: Function, onViolation?: 'reject'|'skip'}} [opts]
 */
export async function copyTreePortable(srcRoot, dstRoot, opts = {}) {
  const {
    algo = 'sha256',
    chunkBytes = DEFAULT_CHUNK_BYTES,
    signal,
    onProgress,
    onViolation = 'reject',
    ignorePatterns = [],
    fsImpl = fsp,
  } = opts;
  const srcReal = fs.realpathSync(srcRoot);
  if (fs.existsSync(dstRoot) && fs.readdirSync(dstRoot).length > 0) {
    throw STORAGE_ERRORS.CONFIG_INVALID(`目标目录非空：${dstRoot}`);
  }
  fs.mkdirSync(dstRoot, { recursive: true, mode: 0o700 });
  const scan = await scanTreeAsync(srcRoot, { signal, ignorePatterns, fsImpl });
  const entries = scan.entries;
  const files = entries.filter((e) => e.kind === 'file');
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  const results = [];
  let done = 0;
  let bytesDone = 0;
  for (const entry of entries) {
    throwIfAborted(signal);
    const dstAbs = path.join(dstRoot, entry.rel);
    if (entry.kind === 'dir') {
      await fsp.mkdir(dstAbs, { recursive: true, mode: 0o700 });
      results.push({ path: entry.rel, kind: 'dir', mode: entry.mode, mtimeNs: entry.mtimeNs });
      continue;
    }
    if (entry.kind === 'symlink') {
      let real;
      try {
        real = fs.realpathSync(entry.abs);
      } catch {
        if (onViolation === 'skip') continue;
        throw STORAGE_ERRORS.PATH_ESCAPE({ path: entry.rel, reason: 'broken-symlink' });
      }
      if (real !== srcReal && !real.startsWith(`${srcReal}${path.sep}`)) {
        if (onViolation === 'skip') continue;
        throw STORAGE_ERRORS.PATH_ESCAPE({ path: entry.rel, reason: 'symlink-escape', resolved: real });
      }
      await fsp.mkdir(path.dirname(dstAbs), { recursive: true, mode: 0o700 });
      const linkTarget = await fsp.readlink(entry.abs);
      await fsp.symlink(linkTarget, dstAbs);
      results.push({ path: entry.rel, kind: 'symlink', target: fs.readlinkSync(entry.abs) });
      continue;
    }
    if (entry.kind !== 'file') {
      if (onViolation === 'skip') continue;
      throw STORAGE_ERRORS.CONFIG_INVALID(`不支持的文件类型：${entry.rel}`);
    }
    await fsp.mkdir(path.dirname(dstAbs), { recursive: true, mode: 0o700 });
    let copied;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        copied = await copyFileStreaming(entry.abs, dstAbs, { algo, chunkBytes, signal });
        break;
      } catch (error) {
        if (error?.code !== 'ENOENT' || attempt === 2) throw wrapVanished(error, entry.rel);
        await new Promise((r) => setTimeout(r, 20)); // 短暂重试后仍消失 → 失败（不静默丢文件）
      }
    }
    try {
      await fsp.chmod(dstAbs, entry.mode & 0o777);
      const seconds = entry.mtimeNs ? Number(BigInt(entry.mtimeNs) / 1000n) / 1e6 : Date.now() / 1000;
      await fsp.utimes(dstAbs, seconds, seconds);
    } catch {
      /* 元数据保留尽力而为 */
    }
    results.push({ path: entry.rel, kind: 'file', size: copied.bytes, sha256: copied.sha256, mode: entry.mode, mtimeNs: entry.mtimeNs, ino: entry.ino });
    done++;
    bytesDone += copied.bytes;
    onProgress?.({ phase: 'copy', done, total: files.length, bytes: bytesDone, totalBytes });
  }
  return { entries: results, files: results.filter((r) => r.kind === 'file'), fileCount: files.length, totalBytes, root: srcReal, ignored: scan.ignored, vanished: scan.vanished };
}

/** 受控 APFS clone：调用系统 cp（绝对路径、参数数组、无 shell、异步等待）。只在同卷尝试。 */
export async function cloneTreeViaCp(srcRoot, dstRoot, { cpPath = '/bin/cp', timeoutMs = 10 * 60 * 1000, signal = null } = {}) {
  if (typeof cpPath !== 'string' || !path.isAbsolute(cpPath)) {
    return { ok: false, reason: 'cpPath-not-absolute' };
  }
  try {
    fs.accessSync(cpPath, fs.constants.X_OK);
  } catch {
    return { ok: false, reason: 'cp-not-executable' };
  }
  const src = fs.realpathSync(srcRoot);
  const dstParent = path.dirname(path.resolve(dstRoot));
  fs.mkdirSync(dstParent, { recursive: true, mode: 0o700 });
  if (!sameVolume(src, dstParent)) return { ok: false, reason: 'cross-volume' };
  if (fs.existsSync(dstRoot)) return { ok: false, reason: 'dst-exists' };
  // 严格路径校验：src/dst 都必须是绝对路径且 dst 位于预期父目录内
  assertRealPathInside(dstParent, path.resolve(dstRoot), { label: 'clone-dst' });
  const child = spawnOwnedTask('snapshot-copy', cpPath, ['-c', '-R', src, path.resolve(dstRoot)], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const stderrChunks = [];
  child.stderr.on('data', (c) => stderrChunks.push(c));
  const outcome = await new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const killChild = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      killChild();
      resolve({ code: null, aborted: true });
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    if (!settled) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        killChild();
        resolve({ code: null, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
    }
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, error });
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, timedOut: false });
    });
  });
  if (outcome.aborted) return { ok: false, reason: 'aborted' };
  if (outcome.error) return { ok: false, reason: 'spawn-error', error: String(outcome.error) };
  if (outcome.timedOut) return { ok: false, reason: 'cp-timeout', timeoutMs };
  if (outcome.code !== 0) return { ok: false, reason: 'cp-failed', status: outcome.code, stderr: Buffer.concat(stderrChunks).toString('utf8').slice(0, 400) };
  // 结果核对：文件数/字节数与源一致，防止 cp 半途失败留下残缺
  try {
    const srcScan = await walkTreeAsync(src);
    const dstScan = await walkTreeAsync(path.resolve(dstRoot));
    const srcFiles = srcScan.filter((e) => e.kind === 'file');
    const dstFiles = dstScan.filter((e) => e.kind === 'file');
    const srcBytes = srcFiles.reduce((a, f) => a + f.size, 0);
    const dstBytes = dstFiles.reduce((a, f) => a + f.size, 0);
    if (srcFiles.length !== dstFiles.length || srcBytes !== dstBytes) {
      return { ok: false, reason: 'clone-size-mismatch', srcFiles: srcFiles.length, dstFiles: dstFiles.length, srcBytes, dstBytes };
    }
    return { ok: true, files: dstFiles.length, bytes: dstBytes };
  } catch (error) {
    return { ok: false, reason: 'clone-verify-failed', error: String(error) };
  }
}
