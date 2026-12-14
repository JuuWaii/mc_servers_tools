import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { projectWatchItem } from '../auth/watch.js';
import { isUuid } from '../core/ids.js';

const LIMIT = 1024;
const EULA_ACTIONS = new Set(['eula.prepare', 'eula.confirm', 'eula.cancel']);
const SNAPSHOTS = new Map([
  ['desktop.glance', 'DESKTOP_GLANCE_UNAVAILABLE'],
  ['desktop.downloads', 'DESKTOP_DOWNLOADS_UNAVAILABLE'],
  ['desktop.navigation', 'DESKTOP_NAVIGATION_UNAVAILABLE'],
]);

function downloadProgress(task) {
  // A group with unknown length cannot be represented by its current file.
  // The outer archive is a separate file before the index has been inspected.
  const pack = task.pack !== undefined || task.packRate != null || task.files != null ||
    (task.kind === 'import.commit' && task.phase !== 'pack-download');
  const libraries = task.libraries !== undefined || task.libraryRate != null || task.phase === 'loader-libraries';
  if (pack && libraries) return;
  const scope = pack ? 'pack' : libraries ? 'libraries' : 'file';
  const group = scope === 'file' ? null : task[scope];
  if (!group && (pack || libraries || task.parallelProgress != null)) return;
  // bytes/total already cover the whole file, including all range workers.
  const receivedBytes = group ? group.receivedBytes : task.bytes;
  const totalBytes = group ? group.totalBytes : task.total;
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 ||
      !Number.isSafeInteger(receivedBytes) || receivedBytes < 0 || receivedBytes > totalBytes) return;
  if (group?.verifiedBytes !== undefined && (!Number.isSafeInteger(group.verifiedBytes) ||
      group.verifiedBytes < 0 || group.verifiedBytes > receivedBytes)) return;
  return { scope, receivedBytes, totalBytes };
}

// Aggregate the in-memory view only. A partial sum would understate the
// actual rate when any transfer is still gathering its first samples.
function downloadSummary(transfers) {
  if (!transfers) return;
  // Keep list-only providers compatible. Never retry a failed snapshot.
  const live = typeof transfers.liveDownloads === 'function';
  const tasks = live ? transfers.liveDownloads() : transfers.list();
  if (!live && !Array.isArray(tasks)) return;
  let active = 0, waiting = 0, paused = 0, processing = 0;
  let rate = 0;
  let single;
  for (const task of tasks) {
    switch (task.state) {
      case 'downloading': {
        active++;
        single = active === 1 ? task : undefined;
        if (rate === null) break;
        const { meter, speed } = task.packRate ?? task.libraryRate ?? task;
        if ((meter !== 'active' && !(meter === 'stalled' && speed === 0)) ||
            !Number.isSafeInteger(speed) || speed < 0 || !Number.isSafeInteger(rate + speed)) {
          rate = null;
        } else {
          rate += speed;
        }
        break;
      }
      case 'waiting':
      case 'queued':
        waiting++;
        break;
      case 'paused':
        paused++;
        break;
      case 'preparing':
      case 'retrying':
      case 'verifying':
      case 'processing':
        processing++;
        break;
    }
  }
  const progress = single && downloadProgress(single);
  return { active, waiting, paused, processing, bytesPerSecond: active ? rate : null, ...(progress && { progress }) };
}

// The enclosing socket has already checked its private key. Check the live
// static identity separately; a paired client can choose its own clientName.
function desktopSnapshot(input, glance) {
  if (Object.keys(input).length !== 3 || typeof input.sessionToken !== 'string' ||
      !input.sessionToken || input.sessionToken.trim() !== input.sessionToken) {
    return { ok: false, reason: 'invalid-request' };
  }
  const { tokenStore, isClosing } = glance;
  if (isClosing()) return { ok: false, reason: 'DAEMON_CLOSING' };
  const header = 'Bearer ' + input.sessionToken;
  const session = tokenStore.staticStore?.verify(header) && tokenStore.verify(header);
  if (session?.clientName !== 'static-local' || session.expiresAtMs !== null || session.instanceIds !== null ||
      !['read', 'operate', 'admin'].every(scope => tokenStore.hasScope(session, scope))) {
    return { ok: false, reason: 'FORBIDDEN' };
  }
  const sampledAtMs = Date.now();
  if (input.action === 'desktop.downloads') {
    const downloads = downloadSummary(glance.transfers);
    return downloads ? { ok: true, daemonPid: process.pid, sampledAtMs, downloads }
      : { ok: false, reason: 'DESKTOP_DOWNLOADS_UNAVAILABLE' };
  }
  const { instances, processManager, sampling } = glance;
  const { total, rows } = instances.desktopGlance();
  // Never fetch a second page or match by display name. IDs are private to
  // this action, and a bad target invalidates the entire ordered selection.
  let instanceIds;
  if (input.action === 'desktop.navigation') {
    if (!Array.isArray(rows) || rows.length > 8) return { ok: false, reason: SNAPSHOTS.get(input.action) };
    instanceIds = [];
    for (const { id } of rows) {
      if (!isUuid(id) || id !== id.toLowerCase() || instanceIds.includes(id)) {
        return { ok: false, reason: SNAPSHOTS.get(input.action) };
      }
      instanceIds.push(id);
    }
  }
  sampling?.noteGlance(rows);
  const items = rows.map(row => projectWatchItem(row, processManager.watchSnapshot(row.id, sampledAtMs), sampledAtMs));
  const result = { ok: true, daemonPid: process.pid, sampledAtMs, total, items };
  if (instanceIds) result.instanceIds = instanceIds;
  const countdowns = [];
  for (let index = 0; index < Math.min(rows.length, 8); index++) {
    try {
      const row = rows[index];
      const plan = glance.maintenanceCountdown?.glance(row.id, row.state, sampledAtMs);
      if (!plan) continue;
      const { action, state, remainingSeconds } = plan;
      if ((action !== 'stop' && action !== 'restart') || (state !== 'waiting' && state !== 'executing') ||
          !Number.isSafeInteger(remainingSeconds) || remainingSeconds < 0 || remainingSeconds > 1800 ||
          (state === 'executing' && remainingSeconds !== 0)) continue;
      countdowns.push({ index, action, state, remainingSeconds });
    } catch { /* One unavailable plan must not hide other rows or downloads. */ }
  }
  if (countdowns.length) result.countdowns = countdowns;
  try {
    const downloads = downloadSummary(glance.transfers);
    if (downloads) result.downloads = downloads;
  } catch { /* A missing snapshot must not hide the server status. */ }
  return result;
}

// This channel has no HTTP equivalent. The endpoint and credential are made
// available to the native shell through a same-user private file only.
export async function openDesktopControl({ dataDir, nonce, shutdown, eulaRequest, directoryRequest, revealDownload, glance, exit }) {
  const runtime = fs.realpathSync(path.join(dataDir, 'runtime'));
  const record = path.join(runtime, 'desktop-control.json');
  const root = fs.mkdtempSync(path.join('/private/tmp', 'mc01-ipc-'));
  fs.chmodSync(root, 0o700);
  const endpoint = path.join(root, 'control');
  const key = randomBytes(32);
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    socket.on('error', () => {});
    socket.setTimeout(3000, () => socket.destroy());
    let data = Buffer.alloc(0);
    const receive = async chunk => {
      if (chunk.length > LIMIT - data.length) { socket.destroy(); return; }
      data = Buffer.concat([data, chunk]);
      const newline = data.indexOf(10);
      if (newline < 0) return;
      socket.off('data', receive);
      socket.setTimeout(0);
      let input;
      try { input = JSON.parse(data.subarray(0, newline).toString('utf8')); }
      catch { socket.end('{"ok":false,"reason":"invalid-request"}\n'); return; }
      if (newline !== data.length - 1 || !input ||
          typeof input.token !== 'string' || !/^[a-f0-9]{64}$/.test(input.token) ||
          !timingSafeEqual(key, Buffer.from(input.token, 'hex'))) {
        socket.end('{"ok":false,"reason":"unauthorized"}\n');
        return;
      }
      if (SNAPSHOTS.has(input.action) && glance) {
        let result;
        try { result = desktopSnapshot(input, glance); }
        catch { result = { ok: false, reason: SNAPSHOTS.get(input.action) }; }
        socket.end(JSON.stringify(result) + '\n');
        return;
      }
      if (input.action === 'imports.inspect-directory' && directoryRequest) {
        const controller = new AbortController();
        socket.once('close', () => controller.abort());
        let result;
        try { result = await directoryRequest(input, controller.signal); }
        catch { result = { ok: false, reason: 'IMPORT_INSPECT_FAILED' }; }
        socket.end(JSON.stringify({ ...result, daemonPid: process.pid }) + '\n');
        return;
      }
      if (EULA_ACTIONS.has(input.action) && eulaRequest) {
        let result;
        try { result = await eulaRequest(input); }
        catch (error) {
          const reason = ['EULA_REQUIRED', 'INSTANCE_NOT_FOUND', 'INSTANCE_BUSY'].includes(error?.code) ? error.code
            : error?.details?.code === 'EULA_INSTANCE_BUSY' ? 'EULA_INSTANCE_BUSY' : 'EULA_WRITE_FAILED';
          result = { ok: false, reason };
        }
        socket.end(JSON.stringify({ ...result, daemonPid: process.pid }) + '\n');
        return;
      }
      if (input.action === 'downloads.reveal' && revealDownload) {
        let result;
        try { result = { ok: true, ...(await revealDownload(input)) }; }
        catch { result = { ok: false, reason: 'DOWNLOAD_LOCATION_UNAVAILABLE' }; }
        socket.end(JSON.stringify({ ...result, daemonPid: process.pid }) + '\n');
        return;
      }
      if (input.action !== 'shutdown') { socket.end('{"ok":false,"reason":"invalid-request"}\n'); return; }
      let result;
      try { result = await shutdown('desktop'); }
      catch { result = { ok: false, reason: 'shutdown-failed' }; }
      if (result.ok) {
        // Run even if the shell disappeared while shutdown was in progress.
        const timer = setTimeout(exit, 500);
        socket.end(JSON.stringify(result) + '\n', () => { clearTimeout(timer); exit(); });
      } else {
        socket.end(JSON.stringify(result) + '\n');
      }
    };
    socket.on('data', receive);
  });
  server.maxConnections = 8;
  let recordWritten = false;
  const cleanup = () => {
    if (recordWritten) {
      try {
        const current = JSON.parse(fs.readFileSync(record, 'utf8'));
        if (current.pid === process.pid && current.nonce === nonce && current.endpoint === endpoint) fs.unlinkSync(record);
      } catch { /* Missing or replaced by another owner. */ }
    }
    try { fs.unlinkSync(endpoint); } catch { /* Already closed. */ }
    try { fs.rmdirSync(root); } catch { /* Preserve unexpected files. */ }
  };
  let temp;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(endpoint, resolve);
    });
    fs.chmodSync(endpoint, 0o600);
    temp = path.join(runtime, `.desktop-control-${randomBytes(12).toString('hex')}`);
    fs.writeFileSync(temp, JSON.stringify({ pid: process.pid, nonce, endpoint, token: key.toString('hex') }), {
      flag: 'wx', mode: 0o600,
    });
    fs.renameSync(temp, record);
    recordWritten = true;
    process.once('exit', cleanup);
    server.once('close', () => {
      process.off('exit', cleanup);
      cleanup();
    });
    return server;
  } catch (error) {
    server.close();
    if (temp) try { fs.unlinkSync(temp); } catch { /* Not created. */ }
    cleanup();
    throw error;
  }
}
