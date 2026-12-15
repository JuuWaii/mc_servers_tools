import { randomUUID } from 'node:crypto';
import fs, { constants as C } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, ERRORS } from '../core/errors.js';
import { SKELETON } from '../runtime/instance-service.js';
import { assertRestoreStartable } from '../storage/restore-recovery.js';
import { libraryProofs, offlineAvailable } from './core-library-proof.mjs';
import { verifyCoreFile } from './core-library.mjs';
import { writeCoreArtifact } from './core-write.mjs';
import { OperationQueueError, runOperation } from './operations.mjs';

const busy = () => new ApiError('INSTANCE_BUSY', '请先停止实例并等待当前操作完成。', { status: 409 });
const notEmpty = () => new ApiError('CORE_TARGET_NOT_EMPTY', '离线安装只适用于从未安装核心的空实例。请新建匹配的实例。', { status: 409 });
const changed = () => new ApiError('CORE_OFFLINE_CHANGED', '核心缓存或目标实例已变化，请刷新后重新核对。', { status: 409 });
const stat = path => fs.lstatSync(path, { bigint: true });
const identity = st => [st.dev, st.ino, st.birthtimeNs].join(':');
const revision = st => [identity(st), st.ctimeNs, st.mtimeNs, st.size].join(':');

function only(path, allowed) {
  // Stop at the first unexpected name, even in a very large world directory.
  const dir = fs.opendirSync(path);
  try {
    for (let entry; (entry = dir.readSync());) {
      if (!allowed.includes(entry.name)) throw notEmpty();
    }
  } finally { dir.closeSync(); }
}

function emptyTarget(services, dataDir, id, row, staging = []) {
  const { instances } = services;
  const current = instances.get(id);
  if (!current || current.deletedAtMs) throw ERRORS.INSTANCE_NOT_FOUND();
  const db = instances.db;
  assertRestoreStartable(db, id);
  if (current.state !== 'stopped' || db.prepare(`SELECT 1 FROM instance_process WHERE instance_id=?
    UNION ALL SELECT 1 FROM instance_lock WHERE instance_id=?
    UNION ALL SELECT 1 FROM instance_port_change WHERE instance_id=?`).get(id, id, id)) throw busy();
  if (current.core !== (row.source === 'mojang' ? 'vanilla' : row.source) || current.mcVersion !== row.gameVersion ||
      (current.coreVersion != null && current.coreVersion !== row.build) || current.loader != null || current.loaderVersion != null) {
    throw new ApiError('CORE_TARGET_MISMATCH', '请选择与该核心来源、游戏版本和构建匹配的实例。', { status: 409 });
  }
  if (db.prepare(`SELECT 1 FROM instance_core_receipt WHERE instance_id=?
    UNION ALL SELECT 1 FROM instance_migration WHERE instance_id=?`).get(id, id)) throw notEmpty();
  const root = join(fs.realpathSync(dataDir), 'instances', id);
  if (current.rootDir !== join(dataDir, 'instances', id) || fs.realpathSync(current.rootDir) !== root) throw changed();
  const snapshot = [current.createdAtMs, current.updatedAtMs, current.coreVersion, root, identity(stat(root))];
  only(root, [...SKELETON, 'eula.txt', 'server.properties']);
  for (const dir of SKELETON) {
    const path = join(root, dir);
    const st = stat(path);
    if (!st.isDirectory()) throw notEmpty();
    only(path, dir === 'tmp' ? staging : []);
    snapshot.push(identity(st));
  }
  for (const name of ['eula.txt', 'server.properties']) {
    const st = fs.lstatSync(join(root, name), { bigint: true, throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1n)) throw notEmpty();
    snapshot.push(st && revision(st));
  }
  return { root, snapshot: JSON.stringify(snapshot) };
}

function removeOwned(path, id) {
  try {
    if (id && fs.realpathSync(path) === path && identity(stat(path)) === id) fs.unlinkSync(path);
  } catch { /* Never clean a replacement, a different parent or an unknown file. */ }
}

function syncDirectory(path) {
  const fd = fs.openSync(path, C.O_DIRECTORY | C.O_NOFOLLOW | C.O_RDONLY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

async function publish({ root, meta, beginCommit, commit }, proof, signal, check) {
  const { row, artifact, file } = proof;
  const staged = [];
  const published = [];
  const names = () => staged.map(entry => entry.name);
  async function stage(dest, write) {
    check(names());
    const name = '.core-' + randomUUID();
    const path = join(root, 'tmp', name);
    const out = await open(path, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o444);
    try {
      const entry = { name, path, dest, id: identity(await out.stat({ bigint: true })) };
      staged.push(entry);
      await write(out);
      await out.sync();
      entry.revision = revision(await out.stat({ bigint: true }));
      return entry;
    } finally { await out.close(); }
  }
  try {
    const jar = await stage(join(root, 'server', 'server.jar'), out =>
      verifyCoreFile(file, row.sha256, row.size, artifact.hashes, signal, out));
    // Verify the independent copy too. A good source alone cannot attest
    // to the staged inode that is about to become the server's executable.
    await verifyCoreFile(jar.path, row.sha256, row.size, artifact.hashes, signal);
    await stage(join(root, '.mc-core.json'), out => out.writeFile(JSON.stringify(meta, null, 2) + '\n'));
    check(names());
    beginCommit();
    check(names());
    // No await from the final permission/selection check to the SQLite
    // receipt. link(2) provides no-replace publication of independent files.
    for (const entry of staged) {
      if (revision(stat(entry.path)) !== entry.revision) throw changed();
      fs.linkSync(entry.path, entry.dest);
      published.push(entry);
      if (identity(stat(entry.path)) !== entry.id) throw changed();
      fs.unlinkSync(entry.path);
      const final = stat(entry.dest);
      if (identity(final) !== entry.id || final.nlink !== 1n) throw changed();
      entry.finalRevision = revision(final);
    }
    syncDirectory(join(root, 'server'));
    syncDirectory(join(root, 'tmp'));
    syncDirectory(root);
    for (const entry of published) {
      if (fs.realpathSync(entry.dest) !== entry.dest || revision(stat(entry.dest)) !== entry.finalRevision) throw changed();
    }
    await commit();
  } catch (error) {
    for (const entry of published.reverse()) removeOwned(entry.dest, entry.id);
    throw error;
  } finally {
    for (const entry of staged) removeOwned(entry.path, entry.id);
  }
}

function safeError(error) {
  if (error instanceof ApiError || error instanceof OperationQueueError) return error;
  if (['ENOSPC', 'EDQUOT'].includes(error.code)) return new ApiError('DISK_FULL', '磁盘剩余空间不足，请清理后重试。', { status: 409 });
  return new ApiError('CORE_OFFLINE_FAILED', '离线安装失败，请检查实例目录、缓存完整性或重新联网核对。', { status: 409 });
}

export function installOffline({ services, dataDir, key, body, authorize }) {
  const { instanceId } = body;
  const { operations } = services;
  try {
    authorize();
    if (!offlineAvailable(services)) throw changed();
    function checkIdle(except) {
      for (const op of operations.runs.values()) {
        if (op.instanceId === instanceId && op.id !== except && !op.settled) throw busy();
      }
    }
    if (services.instanceLocks.inspect(instanceId)) throw busy();
    checkIdle();
    const proofs = libraryProofs(services.instances.db, dataDir);
    const proof = proofs.require(key, body);
    const { row, artifact, file } = proof;
    const target = emptyTarget(services, dataDir, instanceId, row);
    const run = async ({ signal, operationId, progress, beginCommit }) => {
      function check(staging) {
        signal.throwIfAborted();
        authorize();
        checkIdle(operationId);
        if (!offlineAvailable(services) || services.operations !== operations ||
            JSON.stringify(proofs.require(key, body).row) !== JSON.stringify(row) ||
            emptyTarget(services, dataDir, instanceId, row, staging).snapshot !== target.snapshot) throw changed();
      }
      try {
        progress({ phase: 'verifying', done: 0, total: 1 });
        await writeCoreArtifact({
          instanceId, root: target.root, services, source: row.source, operationId, signal, beginCommit, artifact,
          resolved: { gameVersion: row.gameVersion, javaMajor: row.javaMajor,
            ...(row.source === 'folia' && { capabilities: {
              regionThreading: true, pluginCompatibility: 'unverified', tpsMsptComparableToPaper: false,
            } }) },
          downloaded: { sha256: row.sha256, sha1: artifact.hashes.sha1, size: row.size,
            finalUrl: artifact.url, cachePath: file, cacheHit: true },
          verifyCurrent: () => check(),
          publishNew: options => publish(options, proof, signal, check),
        });
        progress({ phase: 'installed', done: 1, total: 1 });
        return { restartRequired: false };
      } catch (error) { throw safeError(error); }
    };
    return runOperation({ services, kind: 'core.install', instanceId, run });
  } catch (error) { throw safeError(error); }
}
