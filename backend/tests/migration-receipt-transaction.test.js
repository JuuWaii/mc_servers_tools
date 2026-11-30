import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { MigrationReceiptTransaction } from '../runtime/migration-receipt-transaction.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (s) => createHash('sha256').update(s).digest('hex');

async function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-mig-receipt-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 20 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name: 'atomic', mcVersion: '1.21.4', core: 'paper', port: 36301 });
  const locks = new InstanceLocks({ db, bootId: 'test-boot' });
  const lockHandle = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'op-1' });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const old = receipts.recordFixture({
    instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
    artifactSha256: sha('old'), artifactSize: 3,
    artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
  });
  const mid = '01a00000-0000-7000-8000-00000000d001';
  const attId = '01a00000-0000-7000-8000-00000000d002';
  const now = Date.now();
  const artifactSha = sha('new-candidate');
  db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, instance.id, '1.21.4', 'paper', '1.21.4-232', '1.21.5', 'paper', '1.21.5-1',
    'prepared', path.join(dir, 'candidate'), null, null, now, now,
  );
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, provider, target_core, target_version, artifact_sha256, artifact_size,
     artifact_source_url, candidate_jar_sha256, trial_attestation_id, old_receipt_id, new_receipt_id,
     operation_id, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, 'promoted', 'paper', 'paper', '1.21.5', artifactSha, 12,
    'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
    artifactSha, attId, old.receiptId, 'receipt-new-atomic', 'op-1', now, now,
  );
  db.prepare('UPDATE instance_migration_txn SET java_runtime_id=?, java_snapshot_json=? WHERE migration_id=?')
    .run('rt21', '{"id":"rt21"}', mid);
  db.prepare(`INSERT INTO instance_migration_trial_attestation
    (id, migration_id, artifact_sha256, candidate_jar_sha256, runtime_id, runtime_snapshot_json, port, loopback,
     ready_kind, evidence_sha256, attested_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    attId, mid, artifactSha, artifactSha, 'rt21', '{"id":"rt21"}', 40000, 1, 'mc-ready', sha('evidence'), now,
  );
  return { dir, db, instance, instanceService, locks, lockToken: lockHandle.ownerToken, mid, attId, old, artifactSha };
}


function snapshot(db, s) {
  return {
    migration: { ...db.prepare('SELECT id,state FROM instance_migration WHERE id=?').get(s.mid) },
    txn: { ...db.prepare('SELECT migration_id,phase,new_receipt_id FROM instance_migration_txn WHERE migration_id=?').get(s.mid) },
    instance: { ...db.prepare('SELECT id,state,mc_version,core,core_version FROM instance WHERE id=?').get(s.instance.id) },
    receipts: db.prepare('SELECT id,status,artifact_sha256 FROM instance_core_receipt WHERE instance_id=? ORDER BY created_at_ms').all(s.instance.id).map((r) => ({ ...r })),
  };
}

function freshSeed() {
  // New real SQLite DB per fault case; same schema/inputs.
  return seed();
}

test('atomic commit: instance + old receipt superseded + new active + migration/txn committed', async () => {
  const s = await freshSeed();
  try {
    const tx = new MigrationReceiptTransaction({ db: s.db, locks: s.locks });
    const result = tx.commit({ instanceId: s.instance.id, migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(result.migrationState, 'switched');
    assert.equal(result.oldReceiptId, s.old.receiptId);
    const inst = s.db.prepare('SELECT mc_version,core,core_version FROM instance WHERE id=?').get(s.instance.id);
    assert.equal(inst.mc_version, '1.21.5');
    assert.equal(inst.core, 'paper');
    assert.equal(inst.core_version, '1.21.5-1');
    assert.equal(s.db.prepare('SELECT status FROM instance_core_receipt WHERE id=?').get(s.old.receiptId).status, 'superseded');
    const active = s.db.prepare("SELECT * FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(s.instance.id);
    assert.equal(active.id, result.receiptId);
    assert.equal(active.migration_id, s.mid);
    assert.equal(active.artifact_sha256, s.artifactSha);
    assert.equal(s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid).state, 'switched');
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'receipt_committed');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('unknown IDs / instance separation / bad lock or trial are rejected without DB changes', async () => {
  const s = await freshSeed();
  try {
    const before = snapshot(s.db, s);
    const tx = new MigrationReceiptTransaction({ db: s.db, locks: s.locks });
    const cases = [
      { instanceId: 'unknown-instance', migrationId: s.mid, lockToken: s.lockToken, code: 'MIGRATION_LOCK_PROOF_MISSING' },
      { instanceId: s.instance.id, migrationId: 'unknown-migration', lockToken: s.lockToken, code: 'MIGRATION_NOT_FOUND' },
      { instanceId: s.instance.id, migrationId: s.mid, lockToken: 'wrong-token', code: 'MIGRATION_LOCK_PROOF_MISSING' },
    ];
    for (const c of cases) {
      assert.throws(() => tx.commit(c), (e) => e.details?.code === c.code, JSON.stringify(c));
    }
    assert.deepEqual(snapshot(s.db, s), before);
    s.db.prepare("UPDATE instance_migration_trial_attestation SET ready_kind='process-ready' WHERE id=?").run(s.attId);
    assert.throws(() => tx.commit({ instanceId: s.instance.id, migrationId: s.mid, lockToken: s.lockToken }),
      (e) => e.details?.code === 'MIGRATION_TRIAL_NOT_MC_READY');
    assert.deepEqual(snapshot(s.db, s), before);
    s.db.prepare("UPDATE instance_migration_trial_attestation SET ready_kind='mc-ready' WHERE id=?").run(s.attId);
    const other = s.instanceService.create({ name: 'other-atomic', mcVersion: '1.21.4', core: 'paper', port: 36302 });
    s.db.prepare('UPDATE instance_migration SET instance_id=? WHERE id=?').run(other.id, s.mid);
    assert.throws(() => tx.commit({ instanceId: s.instance.id, migrationId: s.mid, lockToken: s.lockToken }),
      (e) => e.details?.code === 'MIGRATION_INSTANCE_MISMATCH');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('injected faults at each step roll back all DB rows atomically', async () => {
  for (const fault of ['migration_switched', 'txn_receipt_committed', 'old_receipt_superseded', 'new_receipt_inserted', 'instance_updated']) {
    const s = await freshSeed();
    try {
      const before = snapshot(s.db, s);
      const tx = new MigrationReceiptTransaction({ db: s.db, locks: s.locks, faultAfter: fault });
      assert.throws(() => tx.commit({ instanceId: s.instance.id, migrationId: s.mid, lockToken: s.lockToken }),
        (e) => e.code === 'TEST_FAULT', `${fault} should throw`);
      const after = snapshot(s.db, s);
      assert.deepEqual(after, before, `${fault} must roll back every row`);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});


test('strict reject matrix: old receipt/target/candidate/URL/attestation/process/deleted all fail before commit', async () => {
  const cases = [
    ['old_receipt_id_missing', (s) => s.db.prepare('UPDATE instance_migration_txn SET old_receipt_id=NULL WHERE migration_id=?').run(s.mid), 'OLD_RECEIPT_ID_MISSING'],
    ['target_mismatch', (s) => s.db.prepare("UPDATE instance_migration_txn SET target_version='9.9.9' WHERE migration_id=?").run(s.mid), 'MIGRATION_TXN_TARGET_MISMATCH'],
    ['candidate_not_artifact', (s) => { const h='b'.repeat(64); s.db.prepare('UPDATE instance_migration_txn SET candidate_jar_sha256=? WHERE migration_id=?').run(h, s.mid); s.db.prepare('UPDATE instance_migration_trial_attestation SET candidate_jar_sha256=? WHERE id=?').run(h, s.attId); }, 'MIGRATION_SINGLE_ARTIFACT_REQUIRED'],
    ['url_userinfo', (s) => s.db.prepare('UPDATE instance_migration_txn SET artifact_source_url=? WHERE migration_id=?').run('https://user:pass@fill-data.papermc.io/x', s.mid), 'MIGRATION_PROVENANCE_UNTRUSTED'],
    ['url_fragment', (s) => s.db.prepare('UPDATE instance_migration_txn SET artifact_source_url=? WHERE migration_id=?').run('https://fill-data.papermc.io/x#frag', s.mid), 'MIGRATION_PROVENANCE_UNTRUSTED'],
    ['url_port', (s) => s.db.prepare('UPDATE instance_migration_txn SET artifact_source_url=? WHERE migration_id=?').run('https://fill-data.papermc.io:8443/x', s.mid), 'MIGRATION_PROVENANCE_UNTRUSTED'],
    ['trial_java_mismatch', (s) => s.db.prepare('UPDATE instance_migration_trial_attestation SET runtime_id=? WHERE id=?').run('rt-other', s.attId), 'MIGRATION_TRIAL_JAVA_MISMATCH'],
    ['trial_port', (s) => s.db.prepare('UPDATE instance_migration_trial_attestation SET port=25565 WHERE id=?').run(s.attId), 'MIGRATION_TRIAL_PORT_UNTRUSTED'],
    ['trial_evidence', (s) => s.db.prepare('UPDATE instance_migration_trial_attestation SET evidence_sha256=NULL WHERE id=?').run(s.attId), 'MIGRATION_TRIAL_EVIDENCE_MISSING'],
    ['trial_stale', (s) => s.db.prepare('UPDATE instance_migration_trial_attestation SET attested_at_ms=1 WHERE id=?').run(s.attId), 'MIGRATION_TRIAL_STALE'],
    ['process_row', (s) => s.db.prepare('INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms) VALUES (?,?,?,?,?)').run(s.instance.id, 99999, 'tok', '/x/java', Date.now()), 'INSTANCE_PROCESS_PRESENT'],
    ['soft_deleted', (s) => s.db.prepare('UPDATE instance SET deleted_at_ms=? WHERE id=?').run(Date.now(), s.instance.id), 'INSTANCE_DELETED'],
    ['old_receipt_provider', (s) => s.db.prepare('UPDATE instance_core_receipt SET provider=? WHERE id=?').run('mojang', s.old.receiptId), 'OLD_RECEIPT_INVALID'],
  ];
  for (const [name, mutate, code] of cases) {
    const s = await freshSeed();
    try {
      mutate(s);
      const before = snapshot(s.db, s);
      const tx = new MigrationReceiptTransaction({ db: s.db, locks: s.locks });
      assert.throws(() => tx.commit({ instanceId: s.instance.id, migrationId: s.mid, lockToken: s.lockToken }),
        (e) => e.details?.code === code, `${name} expected ${code}`);
      assert.deepEqual(snapshot(s.db, s), before, `${name} must not write`);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});
