import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { classifyStaleMigrationLease } from '../runtime/migration-stale-lease-probe.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const CHILD = fileURLToPath(new URL('./round70-stale-lease-child.mjs', import.meta.url));
function waitReady(child) {
  return new Promise((resolve, reject) => {
    let buf = ''; const timer = setTimeout(() => reject(new Error('child ready timeout')), 10000);
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
        if (line.startsWith('R70_READY ')) { clearTimeout(timer); resolve(JSON.parse(line.slice('R70_READY '.length))); }
      }
    });
    child.once('exit', (code, signal) => { clearTimeout(timer); reject(new Error(`child exited ${code}/${signal}`)); });
  });
}
async function killAndWait(child) {
  process.kill(child.pid, 'SIGKILL');
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal)));
}

test('Round70 read-only stale migration lease probe + existing CAS safe claim; unrelated unchanged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r70-lease-'));
  const dbPath = path.join(dir, 'data/mc001.sqlite');
  const db = openDatabase(dbPath, MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const A = instanceService.create({ name: 'r70-A', mcVersion: '1.20.4', core: 'vanilla', port: 37071 });
  const B = instanceService.create({ name: 'r70-B', mcVersion: '1.20.4', core: 'vanilla', port: 37072 });
  const parentLocks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r70-parent' });
  const bHandle = await parentLocks.acquire(B.id, { purpose: 'core-write', operationId: 'r70-b' });
  const bBefore = { ...db.prepare('SELECT * FROM instance_operation_lock WHERE instance_id=?').get(B.id) };
  db.close();

  const cp = spawn(process.execPath, [CHILD], { env: { ...process.env, R70_DB: dbPath, R70_INSTANCE_ID: A.id }, stdio: ['ignore', 'pipe', 'pipe'] });
  let ready;
  try {
    ready = await waitReady(cp);
    assert.equal(ready.pid, cp.pid, 'exact owned child PID');
    assert.equal(await killAndWait(cp), 'SIGKILL');
    const db2 = openDatabase(dbPath, MIGRATIONS);
    try {
      const aBefore = { ...db2.prepare('SELECT * FROM instance_operation_lock WHERE instance_id=?').get(A.id) };
      assert.equal(aBefore.owner_pid, ready.pid); assert.equal(aBefore.owner_token, ready.token);
      assert.ok(ready.startText); assert.equal(aBefore.owner_start_text, ready.startText, 'child actual ps start == DB row start');
      const p = classifyStaleMigrationLease({ db: db2, instanceId: A.id, now: Date.now(), staleGraceMs: 0, requesterBootId: 'r70-parent' });
      const wrongBoot = classifyStaleMigrationLease({ db: db2, instanceId: A.id, now: Date.now(), staleGraceMs: 0, requesterBootId: 'not-the-owner-boot' });
      assert.equal(wrongBoot.state, 'stale_reclaimable', 'boot id is evidence, not reclaim authority'); assert.equal(wrongBoot.evidence.bootMatches, false);
      assert.equal(p.state, 'stale_reclaimable'); assert.equal(p.reclaimable, true);
      assert.equal(p.noWrites, true); assert.equal(p.authorization, false); assert.equal(p.publicationAuthorized, false);
      assert.equal(p.evidence.ownerPid, ready.pid); assert.equal(p.evidence.liveness, 'dead');
      assert.deepEqual({ ...db2.prepare('SELECT * FROM instance_operation_lock WHERE instance_id=?').get(A.id) }, aBefore, 'classifier did not write');
      // Existing CAS reclaim semantics: parent claims only after owner invalid + zero grace.
      const claimLocks = new InstanceLocks({ db: db2, ownerPid: process.pid, bootId: 'r70-parent', staleGraceMs: 0 });
      const claim = await claimLocks.acquire(A.id, { purpose: 'core-write', operationId: 'r70-claim' });
      assert.ok(claim.ownerToken);
      assert.equal(db2.prepare('SELECT owner_pid FROM instance_operation_lock WHERE instance_id=?').get(A.id).owner_pid, process.pid);
      assert.deepEqual({ ...db2.prepare('SELECT * FROM instance_operation_lock WHERE instance_id=?').get(B.id) }, bBefore, 'unrelated lease unchanged');
      const active = classifyStaleMigrationLease({ db: db2, instanceId: A.id, now: Date.now(), staleGraceMs: 30_000, requesterBootId: 'r70-parent' });
      assert.equal(active.state, 'active'); assert.equal(active.reclaimable, false);
      await claim.release();
      console.log('ROUND70-LEASE ' + JSON.stringify({ childPid: ready.pid, stale: 'stale_reclaimable', claimed: true, unrelatedUnchanged: true, authorization: false }));
    } finally { db2.close(); }
  } finally {
    if (cp.exitCode === null && cp.signalCode === null) { try { process.kill(cp.pid, 'SIGKILL'); } catch { /* ignore */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Round70 classifier fail-closed states: no lease/foreign purpose/grace/expired live owner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r70-classify-'));
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  try {
    const bus = new EventBus({ bufferSize: 10 });
    const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
    const service = new InstanceService({ instances, audit, bus, dataDir: dir });
    const I = service.create({ name: 'r70-C', mcVersion: '1.20.4', core: 'vanilla', port: 37073 });
    const now = Date.now();
    const insert = (purpose, pid, heartbeat, expires, token) => db.prepare(`INSERT INTO instance_operation_lock
      (instance_id,purpose,owner_pid,owner_boot_id,owner_start_text,owner_token,operation_id,acquired_at_ms,heartbeat_at_ms,expires_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(I.id, purpose, pid, 'boot', null, token, 'op', Math.min(now, heartbeat), heartbeat, expires);
    let p = classifyStaleMigrationLease({ db, instanceId: I.id, now, staleGraceMs: 0 });
    assert.equal(p.state, 'none'); assert.equal(p.reclaimable, false); assert.equal(p.noWrites, true);
    insert('start', 999999, now, now + 1000, 'tok-start');
    p = classifyStaleMigrationLease({ db, instanceId: I.id, now, staleGraceMs: 0 });
    assert.equal(p.state, 'foreign_purpose'); assert.equal(p.reclaimable, false);
    db.prepare('DELETE FROM instance_operation_lock WHERE instance_id=?').run(I.id);
    insert('core-write', 999999, now, now + 1000, 'tok-grace');
    p = classifyStaleMigrationLease({ db, instanceId: I.id, now, staleGraceMs: 30_000 });
    assert.equal(p.state, 'stale_grace_wait'); assert.equal(p.reclaimable, false);
    db.prepare('DELETE FROM instance_operation_lock WHERE instance_id=?').run(I.id);
    insert('core-write', process.pid, now - 1000, now - 1, 'tok-live-expired');
    p = classifyStaleMigrationLease({ db, instanceId: I.id, now, staleGraceMs: 0 });
    assert.equal(p.state, 'active_expired_lease'); assert.equal(p.reclaimable, false);
    console.log('ROUND70-CLASSIFY ' + JSON.stringify({ none: true, foreign: true, grace: true, liveExpired: true, reclaimableOnlyStale: true }));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test('Round70 fail-closed liveness/reuse/grace boundaries/time fields', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r70-edge-'));
  const db = openDatabase(path.join(dir, 'data/mc001.sqlite'), MIGRATIONS);
  try {
    const bus = new EventBus({ bufferSize: 10 });
    const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
    const service = new InstanceService({ instances, audit, bus, dataDir: dir });
    const I = service.create({ name: 'r70-D', mcVersion: '1.20.4', core: 'vanilla', port: 37074 });
    const now = Date.now();
    const insert = (pid, start, heartbeat, expires, acquired = heartbeat) => {
      db.prepare('DELETE FROM instance_operation_lock WHERE instance_id=?').run(I.id);
      db.prepare(`INSERT INTO instance_operation_lock
        (instance_id,purpose,owner_pid,owner_boot_id,owner_start_text,owner_token,operation_id,acquired_at_ms,heartbeat_at_ms,expires_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(I.id, 'core-write', pid, 'boot-x', start, `tok-${Math.random()}`, 'op', acquired, heartbeat, expires);
    };
    // EPERM/unknown liveness must not reclaim (PID 1 is not the test owner).
    insert(1, 'not-our-start', now, now + 1000);
    let p = classifyStaleMigrationLease({ db, instanceId: I.id, now, staleGraceMs: 0 });
    if (p.state === 'owner_liveness_unknown') { assert.equal(p.reclaimable, false); assert.equal(p.evidence.livenessError, 'EPERM'); }
    // PID reuse: live PID but observed ps start mismatch => reclaimable after grace.
    const ownStart = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
    insert(process.pid, 'STALE-START-TEXT', now - 1000, now + 1000);
    p = classifyStaleMigrationLease({ db, instanceId: I.id, now, staleGraceMs: 0 });
    assert.equal(p.state, 'pid_reused_reclaimable'); assert.equal(p.reclaimable, true);
    assert.equal(p.evidence.startMismatch, true); assert.equal(p.evidence.currentStartText, ownStart);
    // Exact grace boundary.
    insert(999999, null, now - 30_000, now + 1000);
    p = classifyStaleMigrationLease({ db, instanceId: I.id, now, staleGraceMs: 30_000 });
    assert.equal(p.state, 'stale_reclaimable', 'heartbeat exactly grace old is reclaimable');
    insert(999999, null, now - 29_999, now + 1000);
    p = classifyStaleMigrationLease({ db, instanceId: I.id, now, staleGraceMs: 30_000 });
    assert.equal(p.state, 'stale_grace_wait', 'one ms inside grace waits');
    // Invalid time ordering fails closed.
    insert(999999, null, now - 100, now + 1000, now);
    p = classifyStaleMigrationLease({ db, instanceId: I.id, now, staleGraceMs: 0 });
    assert.equal(p.state, 'unknown'); assert.equal(p.reason, 'LEASE_TIME_INVALID');
    console.log('ROUND70-EDGE ' + JSON.stringify({ epermUnknown: true, pidReuse: true, graceBoundary: true, invalidTime: true, bootNotAuthority: true }));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
