import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { resolveGenerationManagedLayout } from '../runtime/generation-managed-layout.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r91-layout-'))); }
async function fixture() {
  const dataDir = temp(); const db = openDatabase(path.join(dataDir, 'data/mc001.sqlite'), MIGRATIONS);
  const instanceId = U(1); const nonce = U(9); const instanceRoot = path.join(dataDir, 'instances', instanceId);
  fs.mkdirSync(instanceRoot, { recursive: true });
  db.prepare(`INSERT INTO instance (id,name,mc_version,core,root_dir,state,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?)`).run(instanceId, 'r91', '1.21.4', 'paper', instanceRoot, 'stopped', Date.now(), Date.now());
  const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r91-parent' });
  const lock = await locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r91-op' });
  return { dataDir, db, instanceId, nonce, instanceRoot, locks, lockToken: lock.ownerToken, lock: { operationId: 'r91-op', purpose: 'core-write' } };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.dataDir, { recursive: true, force: true }); }
function resolve(f, over = {}) { return resolveGenerationManagedLayout({ db: f.db, dataDir: f.dataDir, instanceId: f.instanceId, nonce: f.nonce, locks: f.locks, lockToken: f.lockToken, lock: f.lock, ...over }); }

test('Round91 managed layout derives exact DB/default roots, reserved absent, no mkdir, same device, lease', async () => {
  const f = await fixture();
  try {
    const out = resolve(f);
    assert.equal(out.status, 'managed_layout_resolved');
    assert.equal(out.instanceId, f.instanceId); assert.equal(out.nonce, f.nonce);
    assert.equal(out.roots.instanceRoot, f.instanceRoot);
    assert.equal(out.roots.retainedOldRoot, path.join(f.dataDir, 'generations', f.instanceId, `old-${f.nonce}`));
    assert.equal(out.roots.candidateRoot, path.join(f.dataDir, 'generation-staging', f.instanceId, f.nonce));
    assert.equal(out.retainedPathAbsent, true); assert.equal(out.instanceRootPresent, true); assert.equal(out.noMkdir, true); assert.equal(out.noWrites, true);
    assert.equal(out.roots.instanceDev, out.dataDirDev); assert.equal(out.roots.retainedParentDev, out.dataDirDev); assert.equal(out.roots.candidateParentDev, out.dataDirDev);
    assert.equal(fs.existsSync(path.join(f.dataDir, 'generations')), false, 'no mkdir retained parent');
    assert.equal(fs.existsSync(path.join(f.dataDir, 'generation-staging')), false, 'no mkdir staging parent');
    console.log('ROUND91-LAYOUT ' + JSON.stringify({ derived: true, retainedAbsent: true, noMkdir: true, sameDevice: true }));
  } finally { cleanup(f); }
});

test('Round91 layout rejects custom root, aliases/symlinks, retained present, state/process/lock failures', async () => {
  {
    const f = await fixture();
    try {
      f.db.prepare('UPDATE instance SET root_dir=? WHERE id=?').run(path.join(f.dataDir, 'custom', f.instanceId), f.instanceId);
      assert.throws(() => resolve(f), (e) => e.code === 'LAYOUT_ROOT_CUSTOM');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      f.db.prepare('UPDATE instance SET root_dir=? WHERE id=?').run(path.join(f.dataDir, 'Instances', f.instanceId), f.instanceId);
      assert.throws(() => resolve(f), (e) => e.code === 'LAYOUT_ROOT_CUSTOM');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      fs.symlinkSync(path.join(f.dataDir, 'instances'), path.join(f.dataDir, 'generation-staging'));
      assert.throws(() => resolve(f), (e) => e.code === 'LAYOUT_PATH_UNSAFE');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const retained = path.join(f.dataDir, 'generations', f.instanceId, `old-${f.nonce}`); fs.mkdirSync(retained, { recursive: true });
      assert.throws(() => resolve(f), (e) => e.code === 'LAYOUT_RETAINED_PRESENT');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      f.db.prepare('UPDATE instance SET state=\'running\' WHERE id=?').run(f.instanceId);
      assert.throws(() => resolve(f), (e) => e.code === 'LAYOUT_INSTANCE_STATE_INVALID');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      f.db.prepare('INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES (?,?,?,?,?)').run(f.instanceId, 123, 'x', '/java', Date.now());
      assert.throws(() => resolve(f), (e) => e.code === 'LAYOUT_PROCESS_PRESENT');
    } finally { cleanup(f); }
  }
  {
    const f = await fixture();
    try {
      const mismatch = { assertOwned() { return { holderPurpose: 'core-write', holderOperationId: 'other-op' }; } };
      assert.throws(() => resolve(f, { locks: mismatch }), (e) => e.code === 'LAYOUT_LOCK_MISMATCH');
      const lost = { assertOwned() { throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); } };
      assert.throws(() => resolve(f, { locks: lost }), (e) => e.code === 'LAYOUT_LOCK_LOST');
    } finally { cleanup(f); }
  }
});
