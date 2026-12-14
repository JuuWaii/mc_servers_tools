// Managed JDK installation (R10): streamed copy + sha256 + structured tar
// preflight (tar-stream) + staging extraction + atomic activation.
// No human `tar` output parsing and no extraction before preflight passes.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createRequire } from 'node:module';
import { ERRORS } from '../core/errors.js';
import { uuidv7 } from '../core/ids.js';
import { probeJava } from './java.js';

const require = createRequire(import.meta.url);

const DEFAULTS = {
  maxEntries: 20000,
  maxEntryBytes: 2 * 1024 * 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024 * 1024,
  maxArchiveBytes: 2 * 1024 * 1024 * 1024,
  maxRatio: 200,
  maxPathLength: 4096,
};

function findJavaBinary(root, depth = 0) {
  if (depth > 6) return null;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const found = findJavaBinary(full, depth + 1);
      if (found) return found;
    } else if (entry.isFile() && path.basename(root) === 'bin' && entry.name === 'java') {
      return full;
    }
  }
  return null;
}

function slug(value) {
  return String(value ?? 'jdk').toLowerCase().replace(/[^a-z0-9.+_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'jdk';
}

function checkSignal(signal) {
  if (signal?.aborted) throw ERRORS.RUNTIME_INSTALL_CANCELLED();
}

function assertExpectedBuild(probe, input) {
  if (input.expectedMajor && probe.major !== input.expectedMajor) throw ERRORS.JAVA_VERSION_MAJOR_MISMATCH(input.expectedMajor, probe.major);
  if (input.expectedArch && probe.arch !== input.expectedArch) {
    throw ERRORS.RUNTIME_ARCHIVE_INVALID(`架构不匹配：期望 ${input.expectedArch}，实际 ${probe.arch}`);
  }
}

/** Normalize and validate an archive member path; returns a posix-style relative path. */
function safeMember(name, limits) {
  if (typeof name !== 'string' || name.length === 0 || name.length > limits.maxPathLength) {
    throw ERRORS.RUNTIME_ARCHIVE_INVALID('条目路径为空或过长');
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) throw ERRORS.RUNTIME_ARCHIVE_INVALID('条目路径包含 C0 控制字符/NUL/DEL/换行');
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) {
    throw ERRORS.RUNTIME_ARCHIVE_INVALID('归档包含绝对路径');
  }
  const parts = normalized.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.includes('..')) throw ERRORS.RUNTIME_ARCHIVE_INVALID('归档包含越界路径');
  return parts.join('/');
}

function sanitizeMode(mode) {
  const value = Number(mode) & 0o777;
  return value === 0 ? 0o644 : value;
}

/**
 * Preflight pass: reject non-file/dir entries, path escapes, PAX/long-name
 * collisions, and enforce entry/byte/ratio caps. Nothing is written here.
 */
async function preflight(source, limits, signal) {
  const extract = require('tar-stream').extract();
  const sourceStream = fs.createReadStream(source);
  const gunzip = process.getBuiltinModule('node:zlib').createGunzip();
  let failure = null;
  sourceStream.on('error', (error) => { failure ??= error; });
  gunzip.on('error', (error) => { failure ??= error; });
  extract.on('error', (error) => { failure ??= error; });
  const seen = new Set();
  let entries = 0;
  let total = 0;
  extract.on('entry', (header, stream, next) => {
    stream.on('error', (error) => { failure ??= error; extract.destroy(error); });
    try {
      if (header.type !== 'file' && header.type !== 'directory') {
        throw ERRORS.RUNTIME_ARCHIVE_INVALID(`不允许的 tar 条目类型：${header.type} (${String(header.name).slice(0, 120)})`);
      }
      const rel = safeMember(header.name, limits);
      const key = rel.toLowerCase();
      if (seen.has(key)) throw ERRORS.RUNTIME_ARCHIVE_INVALID(`重复/大小写冲突的条目：${rel}`);
      seen.add(key);
      entries += 1;
      if (entries > limits.maxEntries) throw ERRORS.RUNTIME_ARCHIVE_INVALID('条目数超过上限');
      const size = Number(header.size ?? 0);
      if (!Number.isSafeInteger(size) || size < 0 || size > limits.maxEntryBytes) {
        throw ERRORS.RUNTIME_ARCHIVE_INVALID(`单条目大小非法或超限：${rel}`);
      }
      total += size;
      if (total > limits.maxTotalBytes) throw ERRORS.RUNTIME_ARCHIVE_INVALID('解压展开超过总字节上限');
      stream.resume();
      stream.on('end', next);
      stream.on('error', (error) => {
        failure = error;
        extract.destroy(error);
      });
    } catch (error) {
      failure = error;
      extract.destroy(error);
    }
  });
  try {
    await pipeline(sourceStream, gunzip, extract, { signal });
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
  const archiveSize = fs.statSync(source).size;
  if (total > archiveSize * limits.maxRatio || total > limits.maxTotalBytes) {
    throw ERRORS.RUNTIME_ARCHIVE_INVALID('压缩比/展开字节超过安全上限');
  }
  return { entries, total };
}

/** Extract pass: writes only validated file/directory entries with wx, no symlinks. */
async function extractSafe(source, destRoot, limits, signal) {
  const extract = require('tar-stream').extract();
  const sourceStream = fs.createReadStream(source);
  const gunzip = process.getBuiltinModule('node:zlib').createGunzip();
  let failure = null;
  sourceStream.on('error', (error) => { failure ??= error; });
  gunzip.on('error', (error) => { failure ??= error; });
  extract.on('error', (error) => { failure ??= error; });
  extract.on('entry', (header, stream, next) => {
    stream.on('error', (error) => { failure ??= error; extract.destroy(error); });
    try {
      if (header.type !== 'file' && header.type !== 'directory') {
        throw ERRORS.RUNTIME_ARCHIVE_INVALID(`不允许的 tar 条目类型：${header.type}`);
      }
      const rel = safeMember(header.name, limits);
      const dest = path.resolve(destRoot, rel);
      if (dest !== destRoot && !dest.startsWith(`${destRoot}${path.sep}`)) {
        throw ERRORS.RUNTIME_ARCHIVE_INVALID('条目写出目标越界');
      }
      if (header.type === 'directory') {
        fs.mkdirSync(dest, { recursive: true, mode: 0o755 });
        stream.resume();
        stream.on('end', next);
        return;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
      const out = fs.createWriteStream(dest, { flags: 'wx', mode: sanitizeMode(header.mode) });
      stream.pipe(out);
      out.on('finish', () => {
        try {
          fs.chmodSync(dest, sanitizeMode(header.mode));
        } catch {
          /* mode best effort */
        }
        next();
      });
      out.on('error', (error) => {
        failure = error;
        extract.destroy(error);
      });
    } catch (error) {
      failure = error;
      extract.destroy(error);
    }
  });
  try {
    await pipeline(sourceStream, gunzip, extract, { signal });
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
}

export function assertDiskSpace(free, required, margin = 64 * 1024 * 1024) {
  if (!Number.isFinite(free) || free < required + margin) {
    throw ERRORS.DISK_SPACE_INSUFFICIENT({ free, required, margin });
  }
  return true;
}

export function enforceNoSetuid(root) {
  let stripped = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const mode = fs.statSync(full).mode & 0o7777;
        if (mode & 0o6000) {
          fs.chmodSync(full, mode & 0o1777); // strip setuid/setgid, keep sticky/exec bits
          stripped += 1;
        }
      }
    }
  };
  walk(root);
  return stripped;
}

function assertNoSymlinks(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) throw ERRORS.RUNTIME_ARCHIVE_INVALID('解压结果包含符号链接');
    if (entry.isDirectory()) assertNoSymlinks(full);
  }
}

export class JavaInstaller {
  constructor({ dataDir, runtimes, audit, bus, operations, archiveRoots = [], limits = {} }) {
    this.dataDir = dataDir;
    this.runtimes = runtimes;
    this.audit = audit;
    this.bus = bus;
    this.operations = operations;
    this.root = path.join(dataDir, 'runtimes');
    this.archiveRoots = [path.join(this.root, 'downloads'), ...archiveRoots];
    this.limits = { ...DEFAULTS, ...limits };
  }

  startInstall(input, { actor = 'local-shell', requestId = null } = {}) {
    const op = this.operations.create({ kind: 'runtime.install' });
    this.operations.start(op, async ({ signal, progress, beginCommit }) => {
      const result = await this.install(input, { signal, progress, beginCommit, actor, requestId });
      return { runtimeId: result.id, version: result.version, arch: result.arch };
    });
    return op;
  }

  async install(input, { signal, progress, beginCommit, validateBuild, commitRuntime, sourceKind = 'archive', actor, requestId }) {
    if (typeof input.archivePath !== 'string' || !path.isAbsolute(input.archivePath)) {
      throw ERRORS.RUNTIME_ARCHIVE_INVALID('archivePath 必须是绝对路径');
    }
    if (!/\.(tar\.gz|tgz)$/i.test(input.archivePath)) throw ERRORS.RUNTIME_ARCHIVE_INVALID('仅支持 .tar.gz/.tgz JDK 归档');
    if (typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(input.sha256)) {
      throw ERRORS.RUNTIME_ARCHIVE_INVALID('必须提供归档 sha256');
    }
    const archive = path.resolve(input.archivePath);
    if (!fs.existsSync(archive) || !fs.statSync(archive).isFile()) throw ERRORS.RUNTIME_ARCHIVE_INVALID('归档不存在');
    const statBefore = fs.statSync(archive);
    if (statBefore.size > this.limits.maxArchiveBytes) throw ERRORS.RUNTIME_ARCHIVE_INVALID('归档超过大小上限');
    const realArchive = fs.realpathSync(archive);
    const allowedRoots = this.archiveRoots
      .filter(Boolean)
      .map((r) => {
        const resolved = path.resolve(r);
        try {
          return fs.realpathSync(resolved);
        } catch {
          return resolved;
        }
      });
    if (!allowedRoots.some((root) => realArchive === root || realArchive.startsWith(`${root}${path.sep}`))) {
      throw ERRORS.RUNTIME_ARCHIVE_INVALID('archivePath 必须在受控下载目录内');
    }

    const jobId = uuidv7();
    const staging = path.join(this.root, '.staging', jobId);
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    const copy = path.join(staging, 'archive.tgz');
    try {
      progress({ phase: 'copy', done: 0, total: 4 });
      const hash = crypto.createHash('sha256');
      const hasher = new Transform({
        transform(chunk, _enc, cb) {
          hash.update(chunk);
          cb(null, chunk);
        },
      });
      await pipeline(fs.createReadStream(archive), hasher, fs.createWriteStream(copy, { flags: 'wx', mode: 0o600 }), { signal });
      const statAfter = fs.statSync(archive);
      if (statAfter.size !== statBefore.size || statAfter.mtimeMs !== statBefore.mtimeMs || statAfter.ino !== statBefore.ino) {
        throw ERRORS.RUNTIME_ARCHIVE_INVALID('归档在读取期间发生变化（TOCTOU）');
      }
      const actual = hash.digest('hex');
      if (actual !== input.sha256.toLowerCase()) throw ERRORS.RUNTIME_SHA_MISMATCH(input.sha256, actual);
      checkSignal(signal);

      progress({ phase: 'preflight', done: 1, total: 4 });
      const preflightResult = await preflight(copy, this.limits, signal);
      checkSignal(signal);

      progress({ phase: 'extract', done: 2, total: 4 });
      // Disk preflight: require expanded bytes + safety margin before writing.
      const statfs = fs.statfsSync(staging);
      assertDiskSpace(statfs.bsize * statfs.bavail, preflightResult.total);
      const extractRoot = path.join(staging, 'extract');
      fs.mkdirSync(extractRoot, { recursive: true, mode: 0o700 });
      await extractSafe(copy, extractRoot, this.limits, signal);
      assertNoSymlinks(extractRoot);
      enforceNoSetuid(extractRoot);
      checkSignal(signal);

      const javaPath = findJavaBinary(extractRoot);
      if (!javaPath) throw ERRORS.RUNTIME_ARCHIVE_INVALID('归档中未找到 bin/java');
      const jdkRoot = path.dirname(path.dirname(javaPath));
      const probe = probeJava(javaPath);
      assertExpectedBuild(probe, input);
      validateBuild?.(probe);
      const id = `managed-${slug(probe.vendor)}-${slug(probe.version)}-${probe.arch}`;
      const destination = path.join(this.root, id);
      const existing = this.runtimes.db.prepare("SELECT id FROM runtime_java WHERE kind = 'managed' AND (id = ? OR sha256 = ?) LIMIT 1")
        .get(id, actual);
      if (existing || fs.lstatSync(destination, { throwIfNoEntry: false })) {
        throw ERRORS.RUNTIME_ALREADY_INSTALLED(existing?.id ?? id);
      }
      checkSignal(signal);

      progress({ phase: 'activate', done: 3, total: 4 });
      fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
      checkSignal(signal);
      beginCommit?.();
      fs.renameSync(jdkRoot, destination);
      const installedJava = path.join(destination, path.relative(jdkRoot, javaPath));
      let runtime;
      try {
        const installedProbe = probeJava(installedJava);
        if (['vendor', 'version', 'major', 'arch'].some((key) => installedProbe[key] !== probe[key])) {
          throw ERRORS.RUNTIME_ARCHIVE_INVALID('激活后的 Java 信息与暂存探测不一致');
        }
        const now = Date.now();
        runtime = {
          id,
          kind: 'managed',
          vendor: installedProbe.vendor,
          version: installedProbe.version,
          major: installedProbe.major,
          arch: installedProbe.arch,
          binaryArch: installedProbe.binaryArch,
          rosetta: installedProbe.rosetta,
          warnings: installedProbe.warnings,
          absPath: installedJava,
          realPath: installedProbe.realPath,
          sourceUrl: input.sourceUrl ?? null,
          sourceKind,
          sha256: actual,
          verifiedAtMs: now,
          state: 'active',
          pinnedByUser: false,
          createdAtMs: now,
          updatedAtMs: now,
        };
        this.runtimes.db.exec('BEGIN IMMEDIATE');
        try {
          this.runtimes.insert(runtime);
          this.audit.append({ actor, action: 'runtime.install', detail: { runtimeId: id, archive, sha256: actual }, requestId });
          commitRuntime?.(runtime);
          this.runtimes.db.exec('COMMIT');
        } catch (error) {
          this.runtimes.db.exec('ROLLBACK');
          throw error;
        }
      } catch (error) {
        // The synchronous publication above created this exact destination.
        // Return it to private staging if probing or registry publication fails.
        fs.renameSync(destination, jdkRoot);
        throw error;
      }
      this.bus.publish('runtime.installed', { runtimeId: id, version: runtime.version, arch: runtime.arch });
      progress({ phase: 'done', done: 4, total: 4 });
      return runtime;
    } catch (error) {
      if (error?.code === 'CANCELLED' || signal?.aborted || error?.name === 'AbortError') throw ERRORS.RUNTIME_INSTALL_CANCELLED();
      throw error;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
}
