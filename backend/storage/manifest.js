// 快照清单（manifest）：压缩 JSONL 外置 + 库内摘要，避免百万行进 SQLite。
// 清单条目：file {path,kind,size,sha256,mtimeNs,ino,mode} / dir / symlink。
// manifest_hash = SHA-256(规范化后的文件条目 {path,size,sha256} 排序拼接)；
// manifest 文件本身另有 sha256（压缩后）记录在 meta/DB。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { scanTreeAsync, DEFAULT_CHUNK_BYTES } from './copy.js';
import { STORAGE_ERRORS } from './errors.js';

const gunzip = process.getBuiltinModule('node:util').promisify(zlib.gunzip);
export const MANIFEST_FORMAT = 1;
export const MANIFEST_FILE = 'manifest.jsonl.gz';
export const META_FILE = 'meta.json';
export const DATA_DIR = 'data';

export function hashFileStream(abs, { algo = 'sha256', chunkBytes = DEFAULT_CHUNK_BYTES, signal } = {}) {
  return new Promise((resolve, reject) => {
    const hash = createHash(algo);
    let bytes = 0;
    const rs = fs.createReadStream(abs, { highWaterMark: chunkBytes });
    rs.on('data', (chunk) => {
      if (signal?.aborted) {
        rs.destroy(STORAGE_ERRORS.CANCELLED({ reason: 'aborted' }));
        return;
      }
      hash.update(chunk);
      bytes += chunk.length;
    });
    rs.once('error', reject);
    rs.once('end', () => resolve({ sha256: hash.digest('hex'), bytes }));
  });
}

function hashesWithWorkers(files, { algo, concurrency, chunkBytes }) {
  const { Worker } = process.getBuiltinModule('node:worker_threads');
  // 按字节数贪心均衡分片，每片一个 worker（有界：concurrency 已由调用方限制）。
  const shards = Array.from({ length: Math.min(concurrency, files.length) }, () => ({ files: [], bytes: 0 }));
  for (const file of [...files].sort((a, b) => b.size - a.size)) {
    shards.sort((a, b) => a.bytes - b.bytes);
    shards[0].files.push(file);
    shards[0].bytes += file.size;
  }
  return Promise.all(
    shards
      .filter((s) => s.files.length > 0)
      .map(
        (shard) =>
          new Promise((resolve, reject) => {
            const worker = new Worker(new URL('./hash-worker.js', import.meta.url), {
              workerData: { files: shard.files.map((f) => ({ abs: f.abs, rel: f.rel })), algo, chunkBytes },
            });
            worker.once('message', resolve);
            worker.once('error', reject);
            worker.once('exit', (code) => {
              if (code !== 0) reject(new Error(`hash worker exit ${code}`));
            });
          }),
      ),
  ).then((parts) => parts.flat());
}

export function canonicalManifestHash(fileEntries, algo = 'sha256') {
  const rows = fileEntries
    .map((e) => ({ path: e.path, size: e.size, sha256: e.sha256 }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return createHash(algo).update(JSON.stringify(rows)).digest('hex');
}

/**
 * 构建目录清单。reuse 来自上一次清单（path → {size,mtimeNs,ino,sha256}），
 * 仅对 size/mtimeNs/inode 变化的文件重新 hash；内容改动但保留这些元数据的写入
 * 无法靠增量识别（因此快照一致性仍由 quiesce/停服保证，hash 用于校验与复用）。
 */
export async function buildManifest(root, opts = {}) {
  const { algo = 'sha256', concurrency = 1, chunkBytes = DEFAULT_CHUNK_BYTES, reuse = null, signal, onProgress, ignorePatterns = [], fsImpl = fs.promises } = opts;
  const scanStart = performance.now();
  const scan = await scanTreeAsync(root, { signal, ignorePatterns, fsImpl });
  const entries = scan.entries;
  const scanMs = performance.now() - scanStart;
  const files = entries.filter((e) => e.kind === 'file');
  const totalBytes = files.reduce((a, f) => a + f.size, 0);
  const reuseMap = reuse?.files instanceof Map ? reuse.files : reuse?.files ? new Map(Object.entries(reuse.files)) : reuse instanceof Map ? reuse : null;

  const needHash = [];
  const reused = [];
  const reusedSha = new Map();
  for (const file of files) {
    const prev = reuseMap?.get(file.rel);
    if (prev && prev.size === file.size && String(prev.mtimeNs) === String(file.mtimeNs) && Number(prev.ino) === file.ino && prev.sha256) {
      reused.push({ ...file, sha256: prev.sha256 });
      reusedSha.set(file.rel, prev.sha256);
    } else {
      needHash.push(file);
    }
  }
  const hashStart = performance.now();
  const hashed = new Map();
  const workers = Math.max(1, Math.min(concurrency, 8));
  if (workers <= 1 || needHash.length <= 1) {
    for (let i = 0; i < needHash.length; i++) {
      if (signal?.aborted) throw STORAGE_ERRORS.CANCELLED({ reason: 'aborted' });
      const file = needHash[i];
      const res = await hashFileStream(file.abs, { algo, chunkBytes, signal });
      hashed.set(file.rel, res.sha256);
      onProgress?.({ phase: 'hash', done: i + 1, total: needHash.length, bytes: res.bytes, totalBytes });
    }
  } else {
    const parts = await hashesWithWorkers(needHash, { algo, concurrency: workers, chunkBytes });
    for (const part of parts) hashed.set(part.path, part.sha256);
    onProgress?.({ phase: 'hash', done: needHash.length, total: needHash.length, bytes: totalBytes, totalBytes });
  }
  const hashMs = performance.now() - hashStart;

  const resultEntries = entries.map((e) => {
    if (e.kind !== 'file') return { path: e.rel, kind: e.kind, mode: e.mode, mtimeNs: e.mtimeNs, ...(e.kind === 'symlink' ? { target: e.target } : {}) };
    const sha256 = hashed.get(e.rel) ?? reusedSha.get(e.rel);
    if (!sha256) throw STORAGE_ERRORS.SNAPSHOT_FAILED(`文件未完成 hash：${e.rel}`);
    return { path: e.rel, kind: 'file', size: e.size, sha256, mtimeNs: e.mtimeNs, ino: e.ino, mode: e.mode };
  });
  const fileEntries = resultEntries.filter((e) => e.kind === 'file');
  return {
    root,
    algo,
    entries: resultEntries,
    fileEntries,
    fileCount: fileEntries.length,
    totalBytes,
    manifestHash: canonicalManifestHash(fileEntries, algo),
    hashedCount: needHash.length,
    reusedCount: reused.length,
    scanMs,
    hashMs,
    ignored: scan.ignored,
    vanished: scan.vanished,
  };
}

/** 由已复制文件的清单条目（copy 时已算 sha256）构造 manifest，避免二次读盘。 */
export function manifestFromEntries(entries, { algo = 'sha256', root = null, scanMs = 0, hashMs = 0 } = {}) {
  const fileEntries = entries.filter((e) => e.kind === 'file');
  return {
    root,
    algo,
    entries,
    fileEntries,
    fileCount: fileEntries.length,
    totalBytes: fileEntries.reduce((a, e) => a + Number(e.size || 0), 0),
    manifestHash: canonicalManifestHash(fileEntries, algo),
    hashedCount: fileEntries.length,
    reusedCount: 0,
    scanMs,
    hashMs,
  };
}

/** 把 manifest 写成 gzip JSONL（临时文件 → rename），并返回压缩文件 sha256/大小。 */
export async function writeManifest(snapshotDir, manifest) {
  fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
  const finalPath = path.join(snapshotDir, MANIFEST_FILE);
  const tmpPath = `${finalPath}.tmp`;
  const hash = createHash('sha256');
  let bytes = 0;
  const hasher = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  async function* lines() {
    let count = 0;
    for (const entry of manifest.entries) {
      yield JSON.stringify(entry) + '\n';
      if (++count % 2000 === 0) await new Promise((r) => setImmediate(r));
    }
  }
  await pipeline(Readable.from(lines()), zlib.createGzip({ level: 6 }), hasher, fs.createWriteStream(tmpPath, { flags: 'w', mode: 0o600 }));
  const fh = await fsp.open(tmpPath, 'r');
  try {
    await fh.sync(); // 数据+元数据落盘后再 rename
  } finally {
    await fh.close();
  }
  await fsp.rename(tmpPath, finalPath);
  await fsyncDir(snapshotDir);
  return { file: MANIFEST_FILE, path: finalPath, sha256: hash.digest('hex'), bytes, format: MANIFEST_FORMAT };
}

/** 读取 gzip JSONL 清单（含完整性自算 hash）；异步解压/解析，避免阻塞事件循环。 */
export async function readManifest(snapshotDir, { algo = 'sha256', maxBytes = 256 * 1024 * 1024 } = {}) {
  const file = path.join(snapshotDir, MANIFEST_FILE);
  const gz = await fsp.readFile(file);
  if (gz.length > maxBytes) throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ reason: 'manifest-too-large', bytes: gz.length });
  const raw = (await gunzip(gz)).toString('utf8');
  const entries = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ reason: 'manifest-corrupt' });
    }
    if (i % 2000 === 0) await new Promise((r) => setImmediate(r));
  }
  const fileEntries = entries.filter((e) => e.kind === 'file');
  return {
    entries,
    fileEntries,
    fileCount: fileEntries.length,
    totalBytes: fileEntries.reduce((a, e) => a + Number(e.size || 0), 0),
    manifestHash: canonicalManifestHash(fileEntries, algo),
    compressedSha256: createHash('sha256').update(gz).digest('hex'),
    compressedBytes: gz.length,
  };
}

function iterIndexes(total, target) {
  if (target >= total) return Array.from({ length: total }, (_, i) => i);
  if (target === 1) return [0];
  const out = [];
  for (let i = 0; i < target; i++) {
    // Monotonic when target <= total; no O(n^2) includes.
    out.push(Math.round((i * (total - 1)) / (target - 1)));
  }
  return out;
}

/** Deterministic even-spread sample indexes: first/last included; target=1 decides first only. */
export function sampleIndexes(total, target) {
  if (!Number.isInteger(total) || total < 0) throw new Error('total must be a non-negative integer');
  if (!Number.isInteger(target) || target < 1 || target > 10000) throw new Error('target must be an integer 1..10000');
  return iterIndexes(total, Math.min(target, total));
}

async function canonicalDataRoot(dataRoot) {
  const abs = path.resolve(dataRoot);
  let st;
  try { st = await fsp.lstat(abs); } catch { return null; }
  if (st.isSymbolicLink() || !st.isDirectory()) return null;
  // Reject symlink ancestors; allow the common macOS OS aliases /var,/tmp,/etc to /private/* via realpath.
  const parts = abs.split(path.sep).filter(Boolean);
  let cur = path.sep;
  for (const part of parts) {
    cur = path.join(cur, part);
    const cst = await fsp.lstat(cur);
    if (!cst.isSymbolicLink()) continue;
    const real = await fsp.realpath(cur);
    if (!real.startsWith('/private/') || !['var', 'tmp', 'etc'].includes(part)) return null;
  }
  const canonical = await fsp.realpath(abs);
  const cst = await fsp.lstat(canonical);
  if (!cst.isDirectory() || cst.isSymbolicLink()) return null;
  return canonical;
}

async function resolveDataPathNoSymlink(rootResolved, rel) {
  const abs = path.resolve(rootResolved, rel);
  if (abs !== rootResolved && !abs.startsWith(`${rootResolved}${path.sep}`)) return { reason: 'path' };
  const relFromRoot = path.relative(rootResolved, abs);
  let cur = rootResolved;
  for (const part of relFromRoot.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    let st;
    try { st = await fsp.lstat(cur); } catch { return { reason: 'missing' }; }
    if (st.isSymbolicLink()) return { reason: 'symlink' };
    if (cur !== abs && !st.isDirectory()) return { reason: 'not-directory' };
  }
  return { abs };
}

async function hashFileNoFollow(abs, { algo = 'sha256', expectedSize = null, signal } = {}) {
  let fh;
  try {
    fh = await fsp.open(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    return { reason: e.code === 'ELOOP' ? 'symlink' : 'unreadable' };
  }
  try {
    const before = await fh.stat();
    if (!before.isFile() || before.isSymbolicLink()) return { reason: 'not-regular-file' };
    if (!Number.isSafeInteger(before.size) || before.size < 0) return { reason: 'size' };
    if (expectedSize !== null && before.size !== expectedSize) return { reason: 'size', size: before.size };
    const hash = createHash(algo);
    let total = 0;
    for await (const chunk of fh.createReadStream({ autoClose: false })) {
      if (signal?.aborted) throw STORAGE_ERRORS.CANCELLED({ reason: 'aborted' });
      total += chunk.length;
      if (total > before.size) return { reason: 'growth' };
      hash.update(chunk);
    }
    const after = await fh.stat();
    if (total !== before.size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1) {
      return { reason: 'changed' };
    }
    return { sha256: hash.digest('hex'), size: total };
  } finally {
    await fh.close();
  }
}

/**
 * 校验快照数据：manifest 存在、文件齐全、大小/哈希匹配；可选抽样。
 * sample=null 全量；sample 为 1..10000 整数，实际检查 min(sample,fileCount)，
 * 确定性均匀取样且首尾必含；target=1 只取 first。数据路径拒绝 symlink；最终 hash
 * 使用同一 O_NOFOLLOW fd，不重新打开未 pin 的路径。
 */
export async function verifySnapshotData(snapshotDir, opts = {}) {
  const { algo = 'sha256', sample = null, dataRoot = path.join(snapshotDir, DATA_DIR), signal, onProgress } = opts;
  if (sample != null && (!Number.isInteger(sample) || sample < 1 || sample > 10000)) {
    throw STORAGE_ERRORS.CONFIG_INVALID('sample 必须为 1..10000 的整数或 null');
  }
  const manifest = await readManifest(snapshotDir, { algo });
  const rootResolved = await canonicalDataRoot(dataRoot);
  if (!rootResolved) {
    return { ok: false, manifestHash: manifest.manifestHash, compressedSha256: manifest.compressedSha256, checkedCount: 0, fileCount: manifest.fileCount, missing: [], mismatches: [{ path: '.', reason: 'unsafe-data-root' }], sample };
  }
  const entries = manifest.fileEntries;
  const target = sample == null ? entries.length : Math.min(sample, entries.length);
  const needsSampling = sample != null && target > 0 && target < entries.length;
  const orderedEntries = needsSampling ? [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) : entries;
  const selected = needsSampling ? new Set(sampleIndexes(entries.length, target)) : null;
  const mismatches = [];
  const missing = [];
  const checked = [];
  let index = 0;
  for (const entry of orderedEntries) {
    index++;
    if (signal?.aborted) throw STORAGE_ERRORS.CANCELLED({ reason: 'aborted' });
    if (selected && !selected.has(index - 1)) continue;
    const resolved = await resolveDataPathNoSymlink(rootResolved, entry.path);
    if (resolved.reason === 'missing') { missing.push(entry.path); continue; }
    if (resolved.reason) { mismatches.push({ path: entry.path, reason: resolved.reason }); continue; }
    const hashed = await hashFileNoFollow(resolved.abs, { algo, expectedSize: Number(entry.size), signal });
    if (hashed.reason) { mismatches.push({ path: entry.path, reason: hashed.reason, ...(hashed.size !== undefined ? { actual: hashed.size } : {}) }); continue; }
    if (hashed.sha256 !== entry.sha256) mismatches.push({ path: entry.path, reason: 'sha256', expected: entry.sha256, actual: hashed.sha256 });
    else checked.push(entry.path);
    onProgress?.({ phase: 'verify', done: checked.length + mismatches.length + missing.length, total: target });
  }
  return {
    ok: missing.length === 0 && mismatches.length === 0,
    manifestHash: manifest.manifestHash,
    compressedSha256: manifest.compressedSha256,
    checkedCount: checked.length,
    fileCount: manifest.fileCount,
    missing,
    mismatches,
    sample,
  };
}

/** 读取快照 meta.json（异步）。 */
export async function readMeta(snapshotDir) {
  const file = path.join(snapshotDir, META_FILE);
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    throw STORAGE_ERRORS.INVALID_SNAPSHOT('快照 meta.json 缺失或损坏', { dir: snapshotDir });
  }
}

/** 写 meta.json（临时文件 + async fsync + rename + 目录 fsync）。 */
export async function writeMeta(snapshotDir, meta) {
  const file = path.join(snapshotDir, META_FILE);
  const tmp = `${file}.tmp`;
  const fh = await fsp.open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(JSON.stringify(meta, null, 2) + '\n');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, file);
  await fsyncDir(snapshotDir);
  return file;
}

/** 目录 fsync（异步，不阻塞事件循环）。 */
export async function fsyncDir(dir) {
  const fh = await fsp.open(dir, 'r');
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}
