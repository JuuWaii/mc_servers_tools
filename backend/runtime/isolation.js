// R11 isolation primitives: path boundary, world-name validation, port
// preflight and single-instance lock (SQLite CAS). Used by process lifecycle
// (task-13) and by storage/import modules.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ERRORS } from '../core/errors.js';

export const LEVEL_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Resolve `relative` under `rootDir`, rejecting absolute paths, `..` and
 * symlinks whose real target escapes the instance root. */
export function resolveInside(rootDir, relative) {
  if (typeof relative !== 'string' || relative.length === 0) {
    throw ERRORS.PATH_ESCAPE({ relative: String(relative) });
  }
  if (path.isAbsolute(relative) || relative.includes('\u0000')) {
    throw ERRORS.PATH_ESCAPE({ relative, reason: 'absolute-or-nul' });
  }
  const root = path.resolve(rootDir);
  if (!fs.existsSync(root)) throw ERRORS.PATH_ESCAPE({ root, reason: 'root-missing' });
  const realRoot = fs.realpathSync(root);
  const target = path.resolve(root, relative);
  const lexicalInside = target === root || target.startsWith(`${root}${path.sep}`);
  if (!lexicalInside) throw ERRORS.PATH_ESCAPE({ relative, reason: 'dotdot' });
  const inside = (candidate) => candidate === realRoot || candidate.startsWith(`${realRoot}${path.sep}`);

  // Walk to the nearest existing ancestor and verify its real path stays inside.
  let probe = target;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    if (!inside(realProbe)) throw ERRORS.PATH_ESCAPE({ relative, reason: 'symlink' });
  }
  return target;
}

/** Minimal server.properties parser (only the keys we validate). */
export function parseServerProperties(text) {
  const out = {};
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

/**
 * Validate level-name / world-container and return the resolved world root.
 * Rejects paths escaping the instance root (QA R-1).
 */
export function resolveWorldRoot(rootDir, propertiesText) {
  const props = parseServerProperties(propertiesText);
  const levelName = props['level-name'] ?? 'world';
  const worldContainer = props['world-container'] ?? '.';
  if (!LEVEL_NAME_RE.test(levelName) || levelName === '.' || levelName === '..') {
    throw ERRORS.PATH_ESCAPE({ field: 'level-name', value: levelName });
  }
  if (worldContainer !== '.' && worldContainer !== './') {
    if (path.isAbsolute(worldContainer)) throw ERRORS.PATH_ESCAPE({ field: 'world-container', value: worldContainer });
    const segments = worldContainer.split(/[\\/]+/);
    if (segments.some((s) => s === '..')) throw ERRORS.PATH_ESCAPE({ field: 'world-container', value: worldContainer });
  }
  const relative = worldContainer === '.' || worldContainer === './' ? levelName : path.join(worldContainer, levelName);
  return resolveInside(rootDir, relative);
}

// Holds a real IPv4 loopback listener until the caller has committed the
// assignment. Port zero delegates selection to the kernel.
export function reserveLoopbackPort(port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => socket.destroy());
    server.once('error', reject);
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.unref();
      resolve({ port: server.address().port, release: () => new Promise(done => server.close(done)) });
    });
  });
}

/** True when the port can be bound on loopback right now. */
export function isPortAvailable(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) return resolve(false);
    const tester = net.createServer();
    tester.unref();
    tester.once('error', () => resolve(false));
    tester.listen({ port, host, exclusive: true }, () => tester.close(() => resolve(true)));
  });
}

/**
 * Acquire the single-instance lock using one SQLite transaction (CAS).
 * @returns {{instanceId: string, ownerPid: number, acquiredAtMs: number}}
 */
export function acquireInstanceLock(db, instanceId, { pid, bootId = null, now = Date.now() }) {
  if (!Number.isInteger(pid) || pid <= 0) throw ERRORS.BAD_REQUEST('pid 不合法');
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT owner_pid, owner_boot_id FROM instance_lock WHERE instance_id = ?').get(instanceId);
    if (row && row.owner_pid !== null && row.owner_pid !== pid) {
      throw ERRORS.INSTANCE_LOCKED({ instanceId, ownerPid: row.owner_pid });
    }
    if (row) {
      db.prepare('UPDATE instance_lock SET owner_pid = ?, owner_boot_id = ?, acquired_at_ms = ? WHERE instance_id = ?').run(
        pid,
        bootId,
        now,
        instanceId,
      );
    } else {
      db.prepare('INSERT INTO instance_lock (instance_id, owner_pid, owner_boot_id, acquired_at_ms) VALUES (?,?,?,?)').run(
        instanceId,
        pid,
        bootId,
        now,
      );
    }
    db.exec('COMMIT');
    return { instanceId, ownerPid: pid, acquiredAtMs: now };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function releaseInstanceLock(db, instanceId, { pid }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT owner_pid FROM instance_lock WHERE instance_id = ?').get(instanceId);
    if (row && row.owner_pid === pid) {
      db.prepare('DELETE FROM instance_lock WHERE instance_id = ?').run(instanceId);
      db.exec('COMMIT');
      return { released: true };
    }
    db.exec('COMMIT');
    return { released: false };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}


/** Stable process identity for stop/kill safety (QA R-6). */
export function buildStartToken({ bootEpoch, pid, procStartEpoch, argv = [] }) {
  const normalized = [String(bootEpoch ?? ''), String(pid ?? ''), String(procStartEpoch ?? ''), ...argv.map(String)].join('\u0000');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}
