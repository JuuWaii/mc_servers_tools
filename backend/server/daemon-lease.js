import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

function leaseError(code) {
  return Object.assign(new Error(code), { code });
}

function privateFile(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o077) !== 0)) {
    throw leaseError('DAEMON_LEASE_INVALID');
  }
  return info;
}

function readMarker(file) {
  const info = privateFile(file);
  if (!info) return null;
  if (info.size < 2 || info.size > 4096) throw leaseError('DAEMON_LOCKED');
  try {
    const marker = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(marker?.pid) || marker.pid <= 0) throw leaseError('DAEMON_LOCKED');
    return marker;
  } catch {
    throw leaseError('DAEMON_LOCKED');
  }
}

function definitelyGone(pid) {
  try { process.kill(pid, 0); }
  catch (error) { return error.code === 'ESRCH'; }
  return false;
}

export function acquireDaemonLease(dataDir) {
  const runtime = path.join(dataDir, 'runtime');
  fs.mkdirSync(runtime, { recursive: true, mode: 0o700 });
  const dir = fs.lstatSync(runtime);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022) !== 0) {
    throw leaseError('DAEMON_LEASE_INVALID');
  }

  // SQLite keeps the advisory OS lock until this connection closes, including
  // after an unclean exit. The separate lease file never holds instance data.
  const leaseFile = path.join(runtime, 'daemon-lease.sqlite');
  if (!privateFile(leaseFile)) {
    try { fs.closeSync(fs.openSync(leaseFile, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  privateFile(leaseFile);
  const db = new DatabaseSync(leaseFile);
  const markerFile = path.join(runtime, 'daemon.lock');
  const owner = randomUUID();
  const draft = path.join(runtime, '.daemon-lock-' + owner);
  let active = false;
  try {
    db.exec('BEGIN EXCLUSIVE');
    // A running daemon built before the lease existed only has the marker.
    const marker = readMarker(markerFile);
    if (marker && !definitelyGone(marker.pid)) throw leaseError('DAEMON_LOCKED');
    fs.writeFileSync(draft, JSON.stringify({ pid: process.pid, owner, startedAtMs: Date.now() }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(draft, markerFile);
    active = true;
  } catch (error) {
    db.close();
    if (error.errcode === 5 || error.errcode === 6) throw leaseError('DAEMON_LOCKED');
    throw error;
  } finally {
    try { fs.unlinkSync(draft); } catch { /* absent after rename */ }
  }

  return {
    release() {
      if (!active) return;
      active = false;
      try {
        if (readMarker(markerFile)?.owner === owner) fs.unlinkSync(markerFile);
      } catch { /* Preserve unknown markers. */ }
      finally { db.close(); }
    },
  };
}
