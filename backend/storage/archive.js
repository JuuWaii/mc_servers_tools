import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { Readable, Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import tar from 'tar-stream';
import { ApiError, ERRORS } from '../core/errors.js';
import { STORAGE_ERRORS } from './errors.js';
import { buildManifest, fsyncDir, readManifest, readMeta, writeManifest, writeMeta } from './manifest.js';
import { checkQuota, removeDirSafe, snapshotDir } from './paths.js';
import { readWorldMeta } from './worlds.js';

const FORMAT = 'mc001.backup-archive.v1';
const MIME = 'application/gzip';
const MAX_WIRE = 2 * 1024 ** 3;
const RESUME_HEADER = 'x-blockisle-backup-resume';
const BLOCK_BYTES = 1024 ** 2;
const SMALL_FILE_BYTES = 64 * 1024;
const MAX_DATA = 8 * 1024 ** 3;
const MAX_ENTRIES = 50_000;
const MAX_METADATA = 64 * 1024;
const SHA256 = /^[a-f0-9]{64}$/;

function invalidArchive(message = '备份包格式无效或内容损坏') {
  return new ApiError('STORAGE_ARCHIVE_INVALID', message, { status: 400 });
}

function parseRelative(rel) {
  if (typeof rel !== 'string' || rel.length > 1024 || /[\\:\x00-\x1f\x7f]/.test(rel)) throw invalidArchive();
  const parts = rel.split('/');
  if (parts.length > 32 || parts.some(part => !part || part === '.' || part === '..')) throw invalidArchive();
  return parts;
}

function directoryHash(entries) {
  return createHash('sha256').update(JSON.stringify(entries.filter(entry => entry.kind === 'dir').map(entry => entry.path).sort())).digest('hex');
}

function copyCoreFacts(instance) {
  const value = text => typeof text === 'string' && text.length > 0 && text.length <= 128 && !/[\x00-\x1f]/.test(text) ? text : null;
  return {
    gameVersion: value(instance?.gameVersion),
    core: {
      type: value(instance?.core?.type), version: value(instance?.core?.version),
      loader: value(instance?.core?.loader), loaderVersion: value(instance?.core?.loaderVersion),
    },
  };
}

function validateDescriptor(input) {
  if (input?.format !== FORMAT || !SHA256.test(input.manifestHash) || !SHA256.test(input.directoryHash)
      || !Number.isSafeInteger(input.fileCount) || input.fileCount < 1 || input.fileCount > MAX_ENTRIES
      || !Number.isSafeInteger(input.totalBytes) || input.totalBytes < 1 || input.totalBytes > MAX_DATA) throw invalidArchive();
  const instance = copyCoreFacts(input.instance);
  if (!instance.gameVersion || !instance.core.type) throw invalidArchive('备份包缺少游戏或核心版本');
  const sourceCreatedAtMs = Number.isSafeInteger(input.sourceCreatedAtMs) && input.sourceCreatedAtMs > 0
    && input.sourceCreatedAtMs < 8.64e15 ? input.sourceCreatedAtMs : null;
  return { ...input, instance, sourceCreatedAtMs };
}

function limitBytes(max, error) {
  let total = 0;
  return new Transform({ transform(chunk, _encoding, done) {
    total += chunk.length;
    if (total > max) done(error());
    else done(null, chunk);
  } });
}

function sameFile(before, after) {
  return after.isFile() && after.nlink === 1 && before.dev === after.dev && before.ino === after.ino
    && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

export function readBackupResume(req) {
  const values = req.headersDistinct[RESUME_HEADER];
  if (!values) return null;
  const match = values.length === 1 && /^v1 ([1-9][0-9]{0,9}) ([0-9a-f]{64})$/.exec(values[0]);
  if (!match || Number(match[1]) > MAX_WIRE || req.headers.range !== undefined || req.headers['if-range'] !== undefined) {
    throw ERRORS.BAD_REQUEST('备份续传请求格式不正确');
  }
  return { header: values[0], offset: Number(match[1]), digest: Buffer.from(match[2], 'hex') };
}

// Hash only bytes the client already has, independently of zlib chunking.
// Keep the HTTP response out of pipeline's destroy chain until we know
// whether to send an archive suffix or a JSON conflict.
async function sendSuffix(chunks, res, resume, start, signal) {
  const mismatch = () => ERRORS.CONFLICT('续传内容与当前备份不符，请从头下载');
  const combined = createHash('sha256');
  let block, consumed = 0;
  // Let pipeline propagate the original error to the tar producer. The default
  // iterator would destroy its source with AbortError on an early mismatch.
  for await (const chunk of chunks.iterator({ destroyOnReturn: false })) {
    let i = 0;
    while (consumed < resume.offset && i < chunk.length) {
      block ??= createHash('sha256');
      const count = Math.min(BLOCK_BYTES - consumed % BLOCK_BYTES, resume.offset - consumed, chunk.length - i);
      block.update(chunk.subarray(i, i + count));
      consumed += count;
      i += count;
      if (consumed % BLOCK_BYTES === 0 || consumed === resume.offset) {
        combined.update(block.digest());
        block = null;
      }
      if (consumed === resume.offset && !timingSafeEqual(combined.digest(), resume.digest)) throw mismatch();
    }
    if (i === chunk.length) continue;
    if (!res.headersSent) start();
    if (!res.write(chunk.subarray(i))) await once(res, 'drain', { signal });
  }
  if (consumed !== resume.offset) throw mismatch();
}

// Small player and chunk metadata files fit in one normal read. Keep the
// same EOF check even on short reads; never read an unbounded, growing file.
async function smallEntry(handle, size, signal) {
  const bytes = Buffer.allocUnsafe(size + 1);
  let offset = 0;
  while (offset <= size) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  signal.throwIfAborted();
  if (offset !== size) throw invalidArchive();
  return bytes.subarray(0, size);
}

/** The caller holds the instance's storage-write lock through the download. */
export async function downloadBackupArchive(snapshots, instanceId, id, res, { resume, signal, authorize }) {
  const { row } = snapshots.get(instanceId, id);
  const { layout } = snapshots.layoutFor(instanceId);
  const dir = snapshotDir(layout, id);
  const dataDir = path.join(dir, 'data');
  if (await fsp.realpath(dataDir) !== dataDir) throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ reason: 'archive-data-root' });
  const [meta, manifest] = await Promise.all([readMeta(dir), readManifest(dir)]);
  if (row.manifestSha256 !== manifest.compressedSha256 || meta.manifest?.manifestHash !== manifest.manifestHash
      || manifest.entries.some(entry => !['file', 'dir'].includes(entry.kind))) {
    throw STORAGE_ERRORS.SNAPSHOT_VERIFY_FAILED({ reason: 'archive-manifest' });
  }
  if (manifest.entries.length > MAX_ENTRIES || manifest.totalBytes > MAX_DATA) throw ERRORS.PAYLOAD_TOO_LARGE('备份超过可下载大小上限');
  const descriptor = validateDescriptor({
    format: FORMAT, instance: meta.instance, manifestHash: manifest.manifestHash, directoryHash: directoryHash(manifest.entries),
    fileCount: manifest.fileCount, totalBytes: manifest.totalBytes,
    sourceCreatedAtMs: meta.source === 'imported' ? meta.sourceCreatedAtMs : row.createdAtMs,
  });
  // tar-stream defaults to the time of each download, which makes unchanged
  // exports impossible to compare. Its mtime field uses signed 32-bit seconds.
  const seconds = Math.floor(row.createdAtMs / 1000);
  const mtime = new Date(Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 0x7fffffff ? seconds * 1000 : 0);
  authorize();
  const start = () => res.writeHead(200, {
    'X-BlockIsle-Backup-Resume': resume?.header ?? 'v1',
    'Content-Type': MIME, 'Content-Disposition': `attachment; filename="mc001-backup-${id}.tar.gz"`,
    'Cache-Control': 'no-store', 'X-Request-Id': res.locals?.requestId ?? '',
  });
  if (!resume) start();
  const pack = tar.pack();
  const destination = resume
    ? (chunks, opts) => sendSuffix(chunks, res, resume, () => { authorize(); start(); }, opts.signal)
    : res;
  const output = pipeline(pack, createGzip(), limitBytes(MAX_WIRE, () => ERRORS.PAYLOAD_TOO_LARGE()), destination, { signal });
  output.catch(() => {});
  let recheckAt = performance.now() + 1000;
  const recheck = () => {
    if (performance.now() >= recheckAt) {
      authorize();
      recheckAt = performance.now() + 1000;
    }
  };
  try {
    pack.entry({ mtime, name: 'backup.json', type: 'file', mode: 0o600 }, JSON.stringify(descriptor));
    for (const row of manifest.entries) {
      signal.throwIfAborted();
      const file = path.join(dataDir, ...parseRelative(row.path));
      const name = `data/${row.path}`;
      if (row.kind === 'dir') {
        pack.entry({ mtime, name, type: 'directory', mode: 0o700 });
        continue;
      }
      if (await fsp.realpath(file) !== file) throw invalidArchive();
      const handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const before = await handle.stat();
        if (!before.isFile() || before.nlink !== 1 || before.size !== row.size) throw invalidArchive();
        signal.throwIfAborted();
        const hash = createHash('sha256');
        const header = { mtime, name, size: row.size, type: 'file', mode: 0o600 };
        if (before.size <= SMALL_FILE_BYTES) {
          const bytes = await smallEntry(handle, before.size, signal);
          recheck();
          hash.update(bytes);
          // The pack callback follows drain or destruction. Do not queue
          // the next file behind a slow or disconnected client.
          await new Promise((resolve, reject) => {
            pack.entry(header, bytes, error => error ? reject(error) : resolve()).once('error', reject);
          });
        } else {
          const verify = new Transform({ transform(chunk, _encoding, done) {
            try { recheck(); } catch (error) { return done(error); }
            hash.update(chunk);
            done(null, chunk);
          } });
          await pipeline(handle.createReadStream({ autoClose: false }), verify, pack.entry(header), { signal });
        }
        if (hash.digest('hex') !== row.sha256 || !sameFile(before, await handle.stat())) throw invalidArchive();
      } finally {
        await handle.close();
      }
    }
    authorize();
    pack.finalize();
    await output;
    if (resume) {
      authorize();
      if (!res.headersSent) start(); // Exact EOF: the complete archive has passed verification.
      res.end();
      await finished(res, { cleanup: true, signal });
    }
  } catch (error) {
    pack.destroy(error);
    // The output error can also interrupt the active tar entry.
    await output.catch(failure => { if (failure instanceof ApiError) throw failure; });
    throw error;
  }
}

async function extractArchive(req, dataDir, backupsDir) {
  const extract = tar.extract();
  const seen = new Set();
  let descriptor;
  let fileCount = 0;
  let fileBytes = 0;
  let writing = Promise.resolve();
  extract.on('entry', (header, stream, next) => {
    const copyEntry = async () => {
      if (header.name === 'backup.json' && !descriptor && seen.size === 0) {
        if (header.type !== 'file' || header.size < 1 || header.size > MAX_METADATA) throw invalidArchive();
        const pieces = [];
        for await (const chunk of stream) pieces.push(chunk);
        descriptor = validateDescriptor(JSON.parse(Buffer.concat(pieces).toString('utf8')));
        const quota = checkQuota(backupsDir, descriptor.totalBytes);
        if (!quota.ok) throw STORAGE_ERRORS.QUOTA_EXCEEDED(quota);
        return;
      }
      if (!descriptor || !header.name.startsWith('data/') || !['file', 'directory'].includes(header.type)) throw invalidArchive();
      const name = header.name.slice(5);
      const relative = header.type === 'directory' ? name.replace(/\/$/, '') : name;
      const pieces = parseRelative(relative);
      if (seen.has(relative) || seen.size >= MAX_ENTRIES) throw invalidArchive();
      seen.add(relative);
      const output = path.join(dataDir, ...pieces);
      if (header.type === 'directory') {
        if (header.size !== 0) throw invalidArchive();
        await fsp.mkdir(output, { recursive: true, mode: 0o700 });
        stream.resume();
        return;
      }
      if (!Number.isSafeInteger(header.size) || header.size < 0) throw invalidArchive();
      fileCount++;
      fileBytes += header.size;
      if (fileCount > descriptor.fileCount || fileBytes > descriptor.totalBytes) throw invalidArchive();
      await fsp.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
      await pipeline(stream, fs.createWriteStream(output, { flags: 'wx', mode: 0o600 }));
      const handle = await fsp.open(output, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    };
    writing = copyEntry();
    writing.then(() => next(), error => next(error));
  });
  const invalidFormat = error => error instanceof ApiError ? error : invalidArchive();
  try {
    await pipeline(
      Readable.from(req.iterator({ destroyOnReturn: false })), limitBytes(MAX_WIRE, () => ERRORS.PAYLOAD_TOO_LARGE()),
      createGunzip(), limitBytes(MAX_DATA + 128 * 1024 ** 2, () => ERRORS.PAYLOAD_TOO_LARGE()), extract,
    );
  } catch (error) {
    throw invalidFormat(error);
  } finally {
    await writing.catch(() => {});
  }
  if (!descriptor || fileCount !== descriptor.fileCount || fileBytes !== descriptor.totalBytes) throw invalidArchive();
  return descriptor;
}

/** Import creates a separate backup. Restore uses the existing compatibility and pre-restore gates. */
export async function importBackupArchive(snapshots, instanceId, worldId, req) {
  if (String(req.headers['content-type']).split(';')[0] !== MIME) throw ERRORS.BAD_REQUEST('请选择 MC-001 导出的 .tar.gz 备份');
  if (Number(req.headers['content-length']) > MAX_WIRE) throw ERRORS.PAYLOAD_TOO_LARGE();
  if (!worldId) throw STORAGE_ERRORS.INVALID_WORLD('请先选择该备份关联的目标世界');
  const world = snapshots.resolveWorld(instanceId, { worldId });
  if (world.status !== 'active') throw STORAGE_ERRORS.INVALID_WORLD();
  const { layout } = snapshots.layoutFor(instanceId);
  if (await fsp.realpath(layout.backups) !== layout.backups) throw STORAGE_ERRORS.PATH_ESCAPE({ reason: 'archive-backups-root' });
  const id = snapshots.uuid();
  const final = snapshotDir(layout, id);
  const staging = await fsp.mkdtemp(path.join(layout.backups, '.staging-import-'));
  let renamed = false;
  try {
    const data = path.join(staging, 'data');
    await fsp.mkdir(data, { mode: 0o700 });
    const descriptor = await extractArchive(req, data, layout.backups);
    const manifest = await buildManifest(data);
    if (manifest.manifestHash !== descriptor.manifestHash || directoryHash(manifest.entries) !== descriptor.directoryHash
        || !manifest.fileEntries.some(entry => entry.path === 'level.dat')) throw invalidArchive('备份包校验失败');
    let importedWorld;
    try { importedWorld = readWorldMeta(data); } catch { throw invalidArchive('备份包没有有效的 level.dat'); }
    if (importedWorld.versionName && importedWorld.versionName !== descriptor.instance.gameVersion) {
      throw invalidArchive('备份包的游戏版本与世界版本不符');
    }
    const now = snapshots.now();
    const written = await writeManifest(staging, manifest);
    const meta = {
      schema: 'mc001.snapshot.v1', source: 'imported', id, instanceId, kind: 'manual', consistency: 'unknown',
      createdAtMs: now, completedAtMs: now, sourceCreatedAtMs: descriptor.sourceCreatedAtMs,
      world: { id: world.id, relPath: world.relPath, levelName: importedWorld.levelName, dataVersion: importedWorld.dataVersion,
        versionName: importedWorld.versionName, levelFingerprint: importedWorld.fingerprint },
      instance: descriptor.instance,
      manifest: { format: 1, file: written.file, sha256: written.sha256, bytes: written.bytes,
        manifestHash: manifest.manifestHash, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes },
    };
    for (const entry of manifest.entries.filter(entry => entry.kind === 'dir').reverse()) {
      await fsyncDir(path.join(data, entry.path));
    }
    await fsyncDir(data);
    await writeMeta(staging, meta);
    await fsp.rename(staging, final);
    renamed = true;
    await fsyncDir(layout.backups);
    const { gameVersion, core } = meta.instance;
    const row = snapshots.repo.insertSnapshot({
      id, instanceId, worldId: world.id, kind: 'manual', consistency: 'unknown', state: 'ready',
      createdAtMs: now, completedAtMs: now, gameVersion, coreType: core.type, coreVersion: core.version,
      loaderType: core.loader, loaderVersion: core.loaderVersion, manifestFormat: 1, manifestPath: written.file,
      manifestSha256: written.sha256, totalFiles: manifest.fileCount, totalBytes: manifest.totalBytes, cloneUsed: 0,
    });
    return { ...snapshots.view(row), ...snapshots.historyFieldsFromMeta(row, meta) };
  } catch (error) {
    removeDirSafe(renamed ? final : staging, { allowedRoots: [layout.backups] });
    throw error;
  }
}
