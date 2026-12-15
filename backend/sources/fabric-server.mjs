// Optional preparation for the official Fabric server launcher. The launcher,
// its receipt, Java, instance configuration and EULA are strictly read-only.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs, { constants as C } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ApiError, ERRORS } from '../core/errors.js';
import { isUuid } from '../core/ids.js';
import { assertComponentJournalClear } from '../components/crash-journal.mjs';
import { classifyMigrationIntegrity } from '../runtime/migration-integrity.js';
import { evaluateGenerationStartupGate } from '../runtime/generation-startup-gate.js';
import { FABRIC_PREPARE } from '../runtime/operations.js';
import { assertRestoreStartable } from '../storage/restore-recovery.js';
import { artifactPath } from './cache.mjs';
import { SOURCE_CATALOG } from './catalog.mjs';
import { catalogFailure } from './catalog-feedback.mjs';
import { cacheKey, readCoreLibraryEntry } from './core-library.mjs';
import { DEFAULT_MAX_BYTES, fetchJson, metadataGet, pinnedHttpsRequest } from './http.mjs';
import { OperationQueueError, runOperation } from './operations.mjs';
import { transferFor } from './transfer-center.mjs';
import { downloadWithRetries } from './verified-transfer.mjs';

const SHA1 = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const RELEASE = /^\d{1,4}\.\d{1,3}(?:\.\d{1,3})?$/;
const LAUNCHER = /^https:\/\/meta\.fabricmc\.net\/v2\/versions\/loader\/([\d.]+)\/(\d+(?:\.\d+){1,3})\/(\d+(?:\.\d+){1,3})\/server\/jar$/;
const conflict = (code, message) => new ApiError(code, message, { status: 409 });
const stale = () => conflict('FABRIC_PLAN_STALE', '实例或官方版本信息已变化，请重新检查原版服务端。');
const unsafe = () => conflict('FABRIC_PATH_UNSAFE', '目录或文件不安全，未替换已有内容。请检查链接和文件权限。');
const busy = () => conflict('INSTANCE_BUSY', '实例有其他任务或待恢复的变更，请完成后再试。');
const coreRequired = () => conflict('FABRIC_CORE_REQUIRED', '请先安装与此实例版本一致的官方 Fabric 启动器。');
const mismatch = () => conflict('FABRIC_SERVER_CONFLICT', '已有原版服务端与官方文件不一致。请手动核对，方屿不会覆盖。');
const temporary = () => conflict('FABRIC_SERVER_TEMP', '发现 Fabric 未完成的临时下载。请确认已正常停服并手动核对临时文件。');
const invalidCache = () => conflict('HASH_MISMATCH', '原版服务端校验不一致，请检查缓存后重试。');
const sourceError = () => new ApiError('FABRIC_SOURCE_UNAVAILABLE', '无法核验 Mojang 官方版本信息，请稍后重新检查。', { status: 502 });

function publicError(error) {
  if (error instanceof ApiError) return error;
  if (error instanceof OperationQueueError) return new ApiError(error.code, error.message, { status: 429 });
  if (['ENOSPC', 'EDQUOT'].includes(error.code)) return conflict('ENOSPC', '磁盘空间不足，请清理后重试。');
  if (['ELOOP', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)) return unsafe();
  return new ApiError('FABRIC_PREPARE_FAILED', '准备原版服务端失败，请检查本机存储后重试。', { status: 500 });
}

// Pin not just the hostname but the exact public object for every request,
// including ranges and retries. Never follow an alternative redirect target.
function direct(url, authorize) {
  return async (address, options) => {
    authorize();
    if (address !== url) throw sourceError();
    const response = await pinnedHttpsRequest(address, options);
    if (response.status >= 300 && response.status < 400) {
      response.stream.destroy();
      throw sourceError();
    }
    return response;
  };
}

async function official(gameVersion, authorize, signal) {
  const manifest = SOURCE_CATALOG.mojang.endpoints.versionManifest;
  let step = 'versions';
  const options = url => ({ signal, timeoutMs: 15_000, maxBytes: 4 * 1024 ** 2,
    allowedHosts: [new URL(url).hostname], requestImpl: direct(url, authorize) });
  try {
    const { json } = await fetchJson(manifest, options(manifest));
    const entry = json.versions.find(v => v.id === gameVersion);
    if (entry?.type !== 'release' || typeof entry.sha1 !== 'string' || !SHA1.test(entry.sha1) ||
        !['piston-meta.mojang.com', 'launchermeta.mojang.com'].some(host =>
          entry.url === 'https://' + host + '/v1/packages/' + entry.sha1 + '/' + gameVersion + '.json')) throw sourceError();
    step = 'version';
    const { buf } = await metadataGet(entry.url, options(entry.url));
    if (createHash('sha1').update(buf).digest('hex') !== entry.sha1) throw sourceError();
    const version = JSON.parse(buf.toString('utf8'));
    const { url, sha1, size } = version.downloads.server;
    if (version.id !== gameVersion || (version.type !== undefined && version.type !== 'release') ||
        typeof sha1 !== 'string' || !SHA1.test(sha1) ||
        !Number.isSafeInteger(size) || size <= 0 || size > DEFAULT_MAX_BYTES ||
        url !== 'https://piston-data.mojang.com/v1/objects/' + sha1 + '/server.jar') throw sourceError();
    return { gameVersion, sha1, size };
  } catch (cause) {
    signal?.throwIfAborted();
    authorize();
    throw catalogFailure(sourceError(), cause, 'mojang', step);
  }
}

const stat = path => fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
const identity = st => [st.dev, st.ino, st.birthtimeNs].join(':');
const revision = st => [identity(st), st.size, st.ctimeNs, st.mtimeNs, st.mode, st.nlink, st.uid, st.gid].join(':');
function directoryInfo(path, optional = false) {
  const st = stat(path);
  if (optional && !st) return null;
  if (!st?.isDirectory() || fs.realpathSync(path) !== path) throw unsafe();
  return st;
}

function directory(path, optional) {
  const st = directoryInfo(path, optional);
  return st && identity(st);
}

function regular(path, optional = false) {
  const st = stat(path);
  if (optional && !st) return null;
  if (!st?.isFile() || st.nlink !== 1n || fs.realpathSync(path) !== path) throw unsafe();
  return st;
}

// Hash from a single checked descriptor. A cache hit is always copied, never
// linked into a world. Only the private staging copy can be published.
async function verifyFile(path, expected, fail, signal, output) {
  const initial = regular(path);
  if (Number(initial.size) !== expected.size) throw fail();
  const input = await open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const version = revision(initial);
    if (revision(await input.stat({ bigint: true })) !== version) throw unsafe();
    const sha1 = expected.sha1 && createHash('sha1');
    const sha256 = expected.sha256 && createHash('sha256');
    let bytes = 0;
    for await (const chunk of input.createReadStream({ autoClose: false, signal })) {
      bytes += chunk.length;
      if (bytes > expected.size) throw fail();
      sha1?.update(chunk);
      sha256?.update(chunk);
      if (output) await output.writeFile(chunk);
    }
    if (bytes !== expected.size || (expected.sha1 && sha1.digest('hex') !== expected.sha1) ||
        (expected.sha256 && sha256.digest('hex') !== expected.sha256)) throw fail();
    if (revision(regular(path)) !== version) throw unsafe();
    return version;
  } finally { await input.close(); }
}

function stopped(ctx) {
  const { services, instanceId: id, authorize } = ctx;
  authorize();
  if (services.isClosing?.() || services.operations.closing) throw busy();
  const db = services.instances.db;
  const row = services.instances.get(id);
  if (!row || row.deletedAtMs != null) throw ERRORS.INSTANCE_NOT_FOUND();
  if (row.state !== 'stopped' || services.processManager?.children?.has(id) ||
      db.prepare('SELECT 1 FROM instance_lock WHERE instance_id=? UNION ALL SELECT 1 FROM instance_process WHERE instance_id=?').get(id, id)) {
    throw conflict('INSTANCE_RUNNING', '请先正常停服，等待游戏进程完全退出。');
  }
  assertRestoreStartable(db, id);
  if (db.prepare('SELECT 1 FROM instance_port_change WHERE instance_id=?').get(id) ||
      !classifyMigrationIntegrity(db, id).startAllowed) throw busy();
  if (row.core !== 'fabric' || typeof row.mcVersion !== 'string' || !RELEASE.test(row.mcVersion)) throw coreRequired();
  const receipt = services.coreReceipts.getActive(id);
  const match = LAUNCHER.exec(receipt?.artifactSourceUrl);
  if (!receipt || !isUuid(receipt.id) || receipt.instanceId !== id || receipt.provider !== 'fabric' ||
      receipt.instanceCore !== 'fabric' || receipt.status !== 'active' || receipt.receiptVersion !== 1 ||
      receipt.gameVersion !== row.mcVersion || receipt.artifactPathRelative !== 'server/server.jar' ||
      match?.[1] !== row.mcVersion || (row.loaderVersion && row.loaderVersion !== match[2]) ||
      !SHA256.test(receipt.artifactSha256) || !Number.isSafeInteger(receipt.artifactSize) ||
      receipt.artifactSize <= 0 || receipt.artifactSize > DEFAULT_MAX_BYTES ||
      !Array.isArray(receipt.launchFlags) || receipt.launchFlags.length) throw coreRequired();
  if (row.rootDir !== join(ctx.dataDir, 'instances', id) || fs.realpathSync(ctx.dataDir) !== ctx.base) throw unsafe();
  return { row, receipt };
}

function capture(ctx, ownerToken) {
  const { services, instanceId, base, root } = ctx;
  services.instanceLocks.assertOwned(instanceId, ownerToken, { purpose: 'core-write' });
  const { row, receipt } = stopped(ctx);
  const baseDir = directoryInfo(base);
  const instancesDir = directoryInfo(join(base, 'instances'));
  const rootDir = directoryInfo(root);
  const launcherDir = directoryInfo(join(root, 'server'));
  const jar = join(root, 'server', 'server.jar');
  const launcher = regular(jar, true);
  if (!launcher) throw coreRequired();
  const fabric = join(root, '.fabric');
  const servers = join(fabric, 'server');
  const fabricDir = directoryInfo(fabric, true);
  const serversDir = directoryInfo(servers, true);
  const dirs = [baseDir, instancesDir, rootDir, launcherDir, fabricDir, serversDir];
  const dest = join(servers, row.mcVersion + '-server.jar');
  // Only the protected post-crash transition qualifies. The launcher's
  // temporary file is never opened, even if its size matches the whole JAR.
  const repair = row.stateReason === 'repair-after-crash';
  const temp = stat(dest + '.tmp');
  if (temp) {
    if (!repair) throw temporary();
    const owner = BigInt(process.getuid());
    if (!temp.isFile() || temp.nlink !== 1n ||
        [...dirs, launcher, temp].some(st => st?.uid !== owner)) throw unsafe();
    if (temp.size > BigInt(DEFAULT_MAX_BYTES)) throw temporary();
  }
  const target = regular(dest, true);
  // Pin the nearest existing parent too: creating then removing a name
  // during an unlocked download must invalidate a maintenance preview.
  const version = createHash('sha256').update(JSON.stringify([
    row, receipt, dirs.map(st => st && identity(st)), revision(launcher), target && revision(target),
    repair && revision(serversDir ?? fabricDir ?? rootDir), temp && revision(temp),
  ])).digest('hex');
  return { version, gameVersion: row.mcVersion, receipt, jar, fabric, servers, dest, ready: !!target,
    retainedTempBytes: temp && Number(temp.size) };
}

// No instance lock across network I/O, queueing or a user pause. Check the
// authoritative row, receipt, launcher bytes and directory identities anew
// in each short critical section. The final validation and link are synchronous.
async function inspect(ctx, expected, publish) {
  const { services, instanceId, signal, operationId, base } = ctx;
  return services.instanceLocks.withLock(instanceId, {
    purpose: 'core-write', waitMs: 0, signal, operationId,
  }, async ({ ownerToken }) => {
    const snapshot = capture(ctx, ownerToken);
    if (expected && expected.version !== snapshot.version) throw stale();
    const { receipt, gameVersion, ready, version, retainedTempBytes } = snapshot;
    if (expected && retainedTempBytes !== undefined && retainedTempBytes > expected.size) throw temporary();
    const gate = await evaluateGenerationStartupGate({ db: services.instances.db, instanceId, journalRoot: join(base, 'generation-journal') });
    if (gate.status !== 'allow' || !['NO_INTENT', 'NO_JOURNAL_ROOT'].includes(gate.reason)) throw busy();
    try { await assertComponentJournalClear({ dataDir: base, instanceId }); }
    catch { throw busy(); }
    await verifyFile(snapshot.jar, { size: receipt.artifactSize, sha256: receipt.artifactSha256 }, coreRequired, signal);
    if (ready && expected) await verifyFile(snapshot.dest, expected, mismatch, signal);
    const recheck = () => {
      signal?.throwIfAborted();
      if (capture(ctx, ownerToken).version !== version) throw stale();
    };
    recheck();
    publish?.(snapshot, recheck);
    return { gameVersion, receiptId: receipt.id, ready, version, retainedTempBytes };
  });
}

function ensure(path) {
  if (!stat(path)) {
    try { fs.mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  return directory(path);
}

function workspace(ctx) {
  const cache = join(ctx.base, 'cache');
  const work = join(cache, 'fabric-server');
  const parent = ensure(cache);
  const own = ensure(work);
  const guard = () => {
    if (directory(cache) !== parent || directory(work) !== own) throw unsafe();
  };
  return { cache, work, guard };
}

function cleanup(area, path, id) {
  area.guard();
  const st = stat(path);
  if (st && identity(st) === id && st.isFile()) fs.unlinkSync(path);
}

function immutable(path, size) {
  const st = regular(path, true);
  if (!st) return false;
  if (Number(st.size) !== size || st.mode & 0o222n) throw invalidCache();
  return true;
}

// The shared library index is administrator-managed. An instance operator
// may reuse an exact official blob, but cannot add or alter library records.
async function lookupLibrary(area, { gameVersion, sha1, size }, url) {
  area.guard();
  if (!directory(join(area.cache, 'core-library'), true)) return;
  const root = join(area.cache, 'artifacts');
  const key = cacheKey({ source: 'mojang', url, hashes: { sha1 }, size });
  const record = await readCoreLibraryEntry(root, key);
  if (!record || record.source !== 'mojang' || record.gameVersion !== gameVersion ||
      record.build !== gameVersion || record.size !== size) return;
  area.guard();
  if (!directory(root, true) || !directory(join(root, record.sha256), true)) return;
  const path = artifactPath(root, record.sha256);
  if (immutable(path, size)) return { path, sha256: record.sha256 };
}

async function obtain(ctx, area, ticket) {
  const { signal, progress, authorize } = ctx;
  const { gameVersion, sha1, size } = ticket;
  const url = 'https://piston-data.mojang.com/v1/objects/' + sha1 + '/server.jar';
  const hit = await lookupLibrary(area, ticket, url);
  if (hit) return hit;
  area.guard();
  const path = join(area.work, sha1 + '.jar');
  if (immutable(path, size)) return { path };
  const tmp = join(area.work, '.download-' + randomUUID());
  const report = (bytes, _total, attempt = 1) => progress({ phase: 'download', done: bytes, bytes, total: size, attempt });
  report(0);
  try {
    // Keep the exact operation signal: TransferCenter owns both the file
    // permit and the resumable ranges, including pause and shutdown.
    await downloadWithRetries(url, {
      dest: tmp, size, hashes: { sha1 }, adaptive: true, maxBytes: size, signal,
      allowedHosts: ['piston-data.mojang.com'], requestImpl: direct(url, authorize),
      displayName: 'Minecraft ' + gameVersion, onProgress: report,
    });
  } catch (error) {
    signal.throwIfAborted();
    authorize();
    if (['HASH_MISMATCH', 'SIZE_MISMATCH'].includes(error.code)) throw invalidCache();
    if (['ENOSPC', 'EDQUOT'].includes(error.code)) throw error;
    throw new ApiError('FABRIC_DOWNLOAD_FAILED', '原版服务端下载失败，请检查网络后重新准备。', { status: 502 });
  }
  area.guard();
  const st = regular(tmp);
  try {
    signal.throwIfAborted();
    authorize();
    if (Number(st.size) !== size) throw invalidCache();
    const fd = fs.openSync(tmp, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    try {
      if (revision(fs.fstatSync(fd, { bigint: true })) !== revision(st)) throw unsafe();
      fs.fchmodSync(fd, 0o444);
    } finally { fs.closeSync(fd); }
    if (identity(regular(tmp)) !== identity(st)) throw unsafe();
    try { fs.linkSync(tmp, path); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { cleanup(area, tmp, identity(st)); }
  if (!immutable(path, size)) throw invalidCache();
  return { path };
}

function publishCopy(ctx, snapshot, recheck, area, copy, pinned) {
  const created = [];
  let linked = false;
  try {
    ctx.beginCommit();
    recheck();
    area.guard();
    const st = regular(copy);
    if (revision(st) !== pinned) throw unsafe();
    if (snapshot.retainedTempBytes !== undefined) {
      // Both directories must still exist. Recheck the pinned temp and
      // maintenance state immediately before the no-replace link.
      recheck();
    } else {
      for (const dir of [snapshot.fabric, snapshot.servers]) {
        if (directory(dir, true)) continue;
        fs.mkdirSync(dir, { mode: 0o700 });
        created.push([dir, directory(dir)]);
      }
      if (stat(snapshot.dest + '.tmp')) throw temporary();
    }
    // link is atomic and fails on an existing name, even a dangling symlink.
    // The link is from an independent staging inode, never the cache blob.
    fs.linkSync(copy, snapshot.dest);
    linked = true;
    // Release the staging name before the instance lock. After publication,
    // never roll back the destination or remove an unrecognised file.
    try {
      cleanup(area, copy, identity(st));
      for (const dir of [snapshot.servers, snapshot.fabric, ctx.root]) {
        const fd = fs.openSync(dir, C.O_RDONLY | C.O_NOFOLLOW | C.O_DIRECTORY);
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
    } catch { ctx.commitWarning({ code: 'FABRIC_SERVER_SYNC_WARNING' }); }
  } catch (error) {
    if (error.code === 'EEXIST') throw mismatch();
    throw error;
  } finally {
    if (!linked) for (const [dir, id] of created.reverse()) {
      try { if (directory(dir) === id) fs.rmdirSync(dir); } catch { /* never remove other contents */ }
    }
  }
}

async function prepare(ctx, ticket) {
  const { signal, progress, authorize } = ctx;
  progress({ phase: 'checking', done: 0, total: 1 });
  await inspect(ctx, ticket, ticket.ready ? (_snapshot, recheck) => {
    ctx.beginCommit();
    recheck();
  } : undefined);
  if (!ticket.ready) {
    const current = await official(ticket.gameVersion, authorize, signal);
    if (current.sha1 !== ticket.sha1 || current.size !== ticket.size) throw stale();
    // A new launcher or another game start during metadata lookup invalidates
    // this preview before any JAR request or cache write.
    await inspect(ctx, ticket);
    const area = workspace(ctx);
    const source = await obtain(ctx, area, ticket);
    progress({ phase: 'verifying', done: 0, total: 1, bytes: 0 });
    signal.throwIfAborted();
    authorize();
    area.guard();
    const copy = join(area.work, '.copy-' + randomUUID());
    const output = await open(copy, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
    let id;
    try {
      id = identity(await output.stat({ bigint: true }));
      await verifyFile(source.path, { ...ticket, sha256: source.sha256 }, invalidCache, signal, output);
      await output.sync();
      await output.close();
      area.guard();
      if (identity(regular(copy)) !== id) throw unsafe();
      const pinned = await verifyFile(copy, ticket, invalidCache, signal);
      progress({ phase: 'preparing', done: 0, total: 1 });
      await inspect(ctx, ticket, (snapshot, recheck) => publishCopy(ctx, snapshot, recheck, area, copy, pinned));
      id = null; // publishCopy released the staging name under the lock
    } finally {
      await output.close();
      if (id) cleanup(area, copy, id);
    }
  }
  // A verified existing JAR or local copy can finish without a file GET.
  transferFor(signal)?.recordReceived(0);
  progress({ phase: 'ready', done: 1, total: 1, bytes: ticket.size });
}

// Tickets are bounded, opaque and local to this daemon. Store no caller
// credentials, network URLs, paths or launch arguments. A failed attempt
// needs a fresh preview; an already verified destination is a no-op.
export function createFabricServer({ services, dataDir }) {
  const tickets = new Map();
  const checking = new Set();
  const running = new Set();
  return async ({ action, instanceId, sessionId, authorize, body }) => {
    authorize();
    if (!isUuid(instanceId) || !sessionId || !services.operations?.transfers ||
        !services.coreReceipts?.getActive || !services.instanceLocks?.withLock || !services.instances?.db) {
      throw new ApiError('FABRIC_UNAVAILABLE', '当前后台无法核验 Fabric 启动器。', { status: 503 });
    }
    const preview = action === 'plan';
    if (preview ? Object.keys(body).length !== 0 :
      action !== 'prepare' || Object.keys(body).length !== 2 || body.confirm !== true ||
      typeof body.fingerprint !== 'string' || !SHA256.test(body.fingerprint)) throw ERRORS.BAD_REQUEST();
    if (checking.has(instanceId) || running.has(instanceId) || checking.size >= 4) throw busy();
    checking.add(instanceId);
    try {
      const base = fs.realpathSync(dataDir);
      const ctx = { services, dataDir, base, root: join(base, 'instances', instanceId), instanceId, authorize };
      for (const [key, value] of tickets) if (value.until <= Date.now()) tickets.delete(key);
      if (preview) {
        const local = await inspect(ctx);
        // Observe stability across metadata lookup and at least 300 ms,
        // without holding the instance lock or delaying ordinary previews.
        const [server] = await Promise.all([
          official(local.gameVersion, authorize),
          local.retainedTempBytes !== undefined && delay(300),
        ]);
        const ticket = { ...local, ...server, instanceId, sessionId, until: Date.now() + 600_000 };
        await inspect(ctx, ticket);
        authorize();
        const fingerprint = randomBytes(32).toString('hex');
        if (tickets.size >= 128) tickets.delete(tickets.keys().next().value);
        tickets.set(fingerprint, ticket);
        return { plan: { ...server, receiptId: local.receiptId, ready: local.ready, fingerprint,
          ...(local.retainedTempBytes !== undefined && { retainedTempBytes: local.retainedTempBytes }) } };
      }
      const ticket = tickets.get(body.fingerprint);
      if (!ticket || ticket.sessionId !== sessionId || ticket.instanceId !== instanceId) throw stale();
      await inspect(ctx, ticket);
      authorize();
      if (ticket.until <= Date.now() || tickets.get(body.fingerprint) !== ticket) throw stale();
      const op = runOperation({
        kind: FABRIC_PREPARE, services, instanceId, remoteFile: !ticket.ready,
        run: async task => {
          try { await prepare({ ...ctx, ...task }, ticket); }
          catch (error) { throw publicError(error); }
        },
      });
      tickets.delete(body.fingerprint);
      running.add(instanceId);
      const release = () => running.delete(instanceId);
      op.done.then(release, release);
      return { operation: services.operations.view(op), kind: FABRIC_PREPARE };
    } catch (error) { throw publicError(error); }
    finally { checking.delete(instanceId); }
  };
}
