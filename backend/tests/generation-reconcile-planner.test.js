import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository } from '../db/repositories.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { persistGenerationIntent, appendGenerationPhase } from '../runtime/new-instance-generation-journal.js';
import { planGenerationReconcile } from '../runtime/generation-reconcile-planner.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const U = (n) => `01a00000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SHA = (x) => x.repeat(64).slice(0, 64);
function temp() { return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r85-plan-'))); }
function tree(root, marker) {
  fs.mkdirSync(path.join(root, 'world'), { recursive: true });
  fs.writeFileSync(path.join(root, 'world/level.dat'), marker);
}
function filesOf(root, rel = '') {
  const out = []; for (const ent of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name; const abs = path.join(root, r);
    if (ent.isDirectory()) out.push(...filesOf(root, r));
    else out.push({ rel: r, size: fs.statSync(abs).size, sha256: createHash('sha256').update(fs.readFileSync(abs)).digest('hex') });
  } return out.sort((a, b) => a.rel < b.rel ? -1 : 1);
}
function witnessFor(root, generationId) {
  const st = fs.lstatSync(root); const files = filesOf(root);
  return { generationId, dev: st.dev, ino: st.ino, files, contentDigest: createHash('sha256').update(JSON.stringify({ schemaVersion: 1, files })).digest('hex') };
}
async function fixture({ fsState }) {
  const base = temp(); const journalParent = path.join(base, 'journal'); fs.mkdirSync(journalParent);
  const instanceRoot = path.join(base, 'running'); const oldGenerationRoot = path.join(base, 'oldgen'); const stagingRoot = path.join(base, 'staging');
  if (fsState === 'old_intact') { tree(instanceRoot, 'OLD'); tree(stagingRoot, 'NEW'); }
  else { tree(oldGenerationRoot, 'OLD'); tree(stagingRoot, 'NEW'); }
  const oldWitness = witnessFor(fsState === 'old_intact' ? instanceRoot : oldGenerationRoot, U(2));
  const newWitness = witnessFor(stagingRoot, U(3));
  const db = openDatabase(path.join(base, 'data/mc001.sqlite'), MIGRATIONS);
  const instances = new InstanceRepository(db); const locks = new InstanceLocks({ db, ownerPid: process.pid, bootId: 'r85-parent' });
  const instanceId = U(1);
  instances.insert({ id: instanceId, name: 'r85', mcVersion: '1.25.0', core: 'vanilla', rootDir: base, state: 'stopped', port: 37401, createdAtMs: Date.now(), updatedAtMs: Date.now() });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true, now: () => Date.now() });
  const oldReceipt = receipts.recordFixture({ instanceId, source: 'mojang', instanceCore: 'vanilla', gameVersion: '1.25.0', artifactSha256: SHA('a'), artifactSize: 10, artifactSourceUrl: 'https://piston-data.mojang.com/v1/objects/server.jar' });
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id,instance_id,from_mc_version,from_core,from_core_version,to_mc_version,to_core,to_core_version,state,candidate_dir,backup_dir,compatibility_json,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(U(10), instanceId, '1.25.0', 'vanilla', '1.25.0', '1.25.0', 'paper', '1.25.0', 'prepared', stagingRoot, oldGenerationRoot, '{}', now, now);
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id,phase,provider,target_core,target_version,artifact_sha256,artifact_size,artifact_source_url,candidate_jar_sha256,old_receipt_id,new_receipt_id,operation_id,commit_nonce,created_at_ms,updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(U(10), 'promoted', 'paper', 'paper', '1.25.0', SHA('b'), 10, 'https://fill-data.papermc.io/v1/objects/new/server.jar', SHA('b'), oldReceipt.receiptId, U(5), 'r85-op', null, now, now);
  const lock = await locks.acquire(instanceId, { purpose: 'core-write', operationId: 'r85-op' });
  const persisted = await persistGenerationIntent({ journalParent, intent: { schemaVersion: 1, instanceId, nonce: U(9), oldGenerationId: U(2), newGenerationId: U(3), oldReceiptId: oldReceipt.receiptId, newReceiptId: U(5), phase: 'prepared' } });
  if (fsState === 'old_moved') await appendGenerationPhase({ journalParent, instanceId, nonce: U(9), phase: 'old_moved', authority: persisted.authority });
  return { base, db, locks, instanceId, journalParent, authority: persisted.authority, lockToken: lock.ownerToken, roots: { db, instanceRoot, oldGenerationRoot, stagingRoot }, witness: { old: oldWitness, new: newWitness } };
}
function cleanup(f) { try { f.db.close(); } catch { /* ignore */ } fs.rmSync(f.base, { recursive: true, force: true }); }

function fsSnapshot(paths) {
  const out = [];
  const walk = (p) => { let st; try { st = fs.lstatSync(p); } catch { return; }
    const row = { p, dev: st.dev, ino: st.ino, mode: st.mode, nlink: st.nlink, size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs };
    if (st.isDirectory()) { out.push(row); for (const n of fs.readdirSync(p).sort()) walk(path.join(p, n)); }
    else if (st.isFile()) { row.sha = createHash('sha256').update(fs.readFileSync(p)).digest('hex'); out.push(row); }
  };
  for (const p of paths) walk(p);
  return out.sort((a, b) => a.p < b.p ? -1 : a.p > b.p ? 1 : 0);
}
function dbSnapshot(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const counts = {}; for (const t of tables) counts[t.name] = db.prepare(`SELECT count(*) c FROM "${t.name}"`).get().c;
  return { dataVersion: db.prepare('PRAGMA data_version').get().data_version, counts };
}
function plannerArgs(f) {
  return { journalParent: f.journalParent, instanceId: f.instanceId, nonce: U(9), authority: f.authority, migrationId: U(10), witness: f.witness, roots: f.roots, locks: f.locks, lockToken: f.lockToken, lock: { operationId: 'r85-op', purpose: 'core-write' } };
}

test('Round85 dry-run planner: exact old witness+DB old yields no-op, never infers boot', async () => {
  const f = await fixture({ fsState: 'old_intact' });
  try {
    const beforeFs = fsSnapshot([f.journalParent, f.roots.instanceRoot, f.roots.oldGenerationRoot, f.roots.stagingRoot]);
    const beforeDb = dbSnapshot(f.db);
    const out = await planGenerationReconcile(plannerArgs(f));
    assert.deepEqual(fsSnapshot([f.journalParent, f.roots.instanceRoot, f.roots.oldGenerationRoot, f.roots.stagingRoot]), beforeFs, 'dry-run made no FS writes');
    assert.deepEqual(dbSnapshot(f.db), beforeDb, 'dry-run made no DB writes');
    assert.equal(out.action, 'noop'); assert.equal(out.status, 'reconcile_dry_run');
    assert.equal(out.reason, 'FS_OLD_DB_OLD_NOOP');
    assert.equal(out.bootInferred, false); assert.equal(out.rollbackDirection, null);
    assert.equal(out.dryRun, true); assert.equal(out.noWrites, true);
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.recoveryAuthorized, false);
    assert.equal(out.observed.fs, 'old_intact'); assert.equal(out.observed.db, 'old');
    assert.ok(out.limitations.includes('SAME_UID_ANCESTOR_NOT_PROTECTED'));
    console.log('ROUND85-RECONCILE ' + JSON.stringify({ action: out.action, bootInferred: false, noWrites: true, authorization: false }));
  } finally { cleanup(f); }
});

test('Round85 dry-run planner: witnessed oldgen + DB old yields exact old rollback', async () => {
  const f = await fixture({ fsState: 'old_moved' });
  try {
    const beforeFs = fsSnapshot([f.journalParent, f.roots.instanceRoot, f.roots.oldGenerationRoot, f.roots.stagingRoot]);
    const beforeDb = dbSnapshot(f.db);
    const out = await planGenerationReconcile(plannerArgs(f));
    assert.deepEqual(fsSnapshot([f.journalParent, f.roots.instanceRoot, f.roots.oldGenerationRoot, f.roots.stagingRoot]), beforeFs, 'dry-run made no FS writes');
    assert.deepEqual(dbSnapshot(f.db), beforeDb, 'dry-run made no DB writes');
    assert.equal(out.action, 'rollback_old'); assert.equal(out.rollbackDirection, 'old');
    assert.equal(out.bootInferred, false); assert.equal(out.dryRun, true); assert.equal(out.noWrites, true);
    assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false); assert.equal(out.recoveryAuthorized, false);
    assert.equal(out.observed.fs, 'old_moved'); assert.equal(out.observed.db, 'old');
  } finally { cleanup(f); }
});


test('Round86 dry-run negative hold/unknown, wrong lease, and same-UID limitation are fail-closed/no-write', async () => {
  {
    const f = await fixture({ fsState: 'old_intact' });
    try {
      f.db.prepare('DELETE FROM instance_migration_txn WHERE migration_id=?').run(U(10));
      const fs0 = fsSnapshot([f.journalParent, f.roots.instanceRoot, f.roots.stagingRoot]);
      const db0 = dbSnapshot(f.db);
      const out = await planGenerationReconcile(plannerArgs(f));
      assert.equal(out.status, 'reconcile_hold'); assert.equal(out.action, 'hold'); assert.equal(out.bootInferred, false);
      assert.equal(out.dryRun, true); assert.equal(out.noWrites, true);
      assert.ok(out.limitations.includes('SAME_UID_ANCESTOR_NOT_PROTECTED'));
      assert.deepEqual(fsSnapshot([f.journalParent, f.roots.instanceRoot, f.roots.stagingRoot]), fs0);
      assert.deepEqual(dbSnapshot(f.db), db0);
    } finally { cleanup(f); }
  }
  {
    const f = await fixture({ fsState: 'old_intact' });
    try {
      fs.writeFileSync(path.join(f.roots.stagingRoot, 'world/level.dat'), 'MUTATED');
      const out = await planGenerationReconcile(plannerArgs(f));
      assert.equal(out.status, 'reconcile_hold'); assert.equal(out.action, 'hold');
      assert.equal(out.bootInferred, false); assert.equal(out.noWrites, true);
    } finally { cleanup(f); }
  }
  {
    const f = await fixture({ fsState: 'old_intact' });
    try {
      const mismatch = { assertOwned() { return { holderPurpose: 'core-write', holderOperationId: 'other-op' }; } };
      await assert.rejects(() => planGenerationReconcile({ ...plannerArgs(f), locks: mismatch }), (e) => e.code === 'GENERATION_RECONCILE_LOCK_MISMATCH');
      const lost = { assertOwned() { throw Object.assign(new Error('lost'), { code: 'LOCK_LOST' }); } };
      await assert.rejects(() => planGenerationReconcile({ ...plannerArgs(f), locks: lost }), (e) => e.code === 'GENERATION_RECONCILE_LOCK_LOST');
    } finally { cleanup(f); }
  }
});
