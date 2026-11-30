import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { openDatabase } from '../db/database.js';
import { InstanceRepository, AuditRepository } from '../db/repositories.js';
import { EventBus } from '../server/events.js';
import { InstanceService } from '../runtime/instance-service.js';
import { CoreReceiptStore } from '../runtime/core-receipts.js';
import { InstanceLocks } from '../runtime/instance-locks.js';
import { MigrationBackupPrepare } from '../runtime/migration-backup-prepare.js';
import { MigrationPublicationExecutor } from '../runtime/migration-publication-executor.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function seed(name, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r22-exec-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name, mcVersion: '1.21.4', core: 'paper', port });
  const root = instance.isolation.rootDir;
  const locks = new InstanceLocks({ db, bootId: `exec-${port}` });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: `op-exec-${port}` });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const oldBytes = Buffer.from(`old-${name}`);
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server', 'server.jar'), oldBytes);
  fs.writeFileSync(path.join(root, '.mc-core.json'), '{"display":true}\n');
  const old = receipts.recordFixture({
    instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
    artifactSha256: sha(oldBytes), artifactSize: oldBytes.length,
    artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
  });
  const mid = `01a00000-0000-7000-8000-${String(port).padStart(12, '0')}`;
  const attId = `eval-exec-${port}`;
  const candidateBytes = Buffer.from(`candidate-${name}`);
  const candidateDir = path.join(dir, 'migration-staging', mid);
  fs.mkdirSync(path.join(candidateDir, 'server'), { recursive: true });
  fs.writeFileSync(path.join(candidateDir, 'server', 'server.jar'), candidateBytes);
  const candidateSha = sha(candidateBytes);
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, instance.id, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', candidateDir, null, null, now, now,
  );
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, provider, target_core, target_version, artifact_sha256, artifact_size,
     artifact_source_url, candidate_jar_sha256, old_receipt_id, operation_id, trial_attestation_id, java_runtime_id,
     created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, 'trial_attested', 'paper', 'paper', '1.21.5', candidateSha, candidateBytes.length,
    'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
    candidateSha, old.receiptId, `op-exec-${port}`, attId, 'rt21', now, now,
  );
  db.prepare(`INSERT INTO instance_migration_trial_attestation
    (id, migration_id, artifact_sha256, candidate_jar_sha256, runtime_id, runtime_snapshot_json,
     port, loopback, ready_kind, evidence_sha256, attested_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    attId, mid, candidateSha, candidateSha, 'rt21', '{"id":"rt21"}', 40000, 1, 'mc-ready', sha('ev'), now - 1000,
  );
  const evidence = {
    evidenceId: attId, migrationId: mid, instanceId: instance.id,
    observedAtMs: now - 1000, candidateSha256: candidateSha, candidateSize: candidateBytes.length,
    oldReceiptId: old.receiptId, oldJarSha256: sha(oldBytes), oldJarSize: oldBytes.length,
  };
  const prep = new MigrationBackupPrepare({ db, instances, receipts, locks, dataDir: dir, resolveTrialEvidence: async () => evidence });
  await prep.prepare({ migrationId: mid, lockToken: lock.ownerToken });
  db.prepare('UPDATE instance_migration_txn SET java_snapshot_json=? WHERE migration_id=?').run('{"id":"rt21"}', mid);
  return { dir, db, instance, instanceService, receipts, locks, lockToken: lock.ownerToken, old, mid, root, candidateDir, candidateBytes, candidateSha, executor: new MigrationPublicationExecutor({ db, instances, receipts, locks, dataDir: dir }) };
}

function fileHashes(root) {
  return ['server/server.jar', '.mc-core.json'].map((rel) => ({ rel, sha256: sha(fs.readFileSync(path.join(root, rel))) }));
}

test('executor swaps one isolated instance under lock + atomic DB CAS; second instance unchanged', async () => {
  const a = await seed('exec-a', 36901);
  const b = await seed('exec-b', 36902);
  try {
    const bBefore = { files: fileHashes(b.root), txn: { ...b.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(b.mid) } };
    const out = await a.executor.execute({ migrationId: a.mid, lockToken: a.lockToken });
    assert.equal(out.status, 'published');
    assert.equal(sha(fs.readFileSync(path.join(a.root, 'server', 'server.jar'))), a.candidateSha);
    assert.equal(a.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(a.mid).state, 'switched');
    assert.equal(a.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(a.mid).phase, 'receipt_committed');
    const active = a.db.prepare("SELECT * FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(a.instance.id);
    assert.equal(active.artifact_sha256, a.candidateSha);
    assert.equal(active.migration_id, a.mid);
    assert.equal(a.db.prepare('SELECT status FROM instance_core_receipt WHERE id=?').get(a.old.receiptId).status, 'superseded');
    assert.equal(a.db.prepare('SELECT mc_version FROM instance WHERE id=?').get(a.instance.id).mc_version, '1.21.5');
    const intentPath = path.join(a.dir, 'migration-publication-intent', `${a.mid}.json`);
    assert.equal(fs.statSync(intentPath).mode & 0o777, 0o444);
    assert.equal(JSON.parse(fs.readFileSync(intentPath, 'utf8')).to.candidateSize, a.candidateBytes.length);
    assert.deepEqual(fileHashes(b.root), bBefore.files, 'B files unchanged');
    assert.deepEqual({ ...b.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(b.mid) }, bBefore.txn);
  } finally {
    a.db.close(); b.db.close(); fs.rmSync(a.dir, { recursive: true, force: true }); fs.rmSync(b.dir, { recursive: true, force: true });
  }
});

test('fault after swap restores verified old JAR, keeps lifecycle fail-closed, no new receipt', async () => {
  const s = await seed('exec-fault-swap', 36903);
  try {
    const oldLive = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
    const svc = new MigrationPublicationExecutor({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, faultAfter: 'after_swap' });
    await assert.rejects(() => svc.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.code === 'TEST_FAULT');
    assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), oldLive, 'old live restored');
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted', 'lifecycle fail-closed');
    assert.equal(s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid).state, 'prepared');
    assert.equal(s.db.prepare("SELECT count(*) c FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(s.instance.id).c, 1);
    assert.equal(s.db.prepare('SELECT status FROM instance_core_receipt WHERE id=?').get(s.old.receiptId).status, 'active');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('fault after precommit does not swap; old live intact; intent remains fail-closed', async () => {
  const s = await seed('exec-fault-pre', 36904);
  try {
    const oldLive = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
    const svc = new MigrationPublicationExecutor({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, faultAfter: 'after_precommit' });
    await assert.rejects(() => svc.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.code === 'TEST_FAULT');
    assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), oldLive);
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'promoted');
    assert.equal(fs.existsSync(path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`)), true);
    assert.equal(s.db.prepare('SELECT status FROM instance_core_receipt WHERE id=?').get(s.old.receiptId).status, 'active');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('incompatible task50 atomic commit conditions are explicit and no swap is left', async () => {
  const s = await seed('exec-incompatible', 36905);
  try {
    s.db.prepare('UPDATE instance_migration_trial_attestation SET ready_kind=? WHERE migration_id=?').run('process-ready', s.mid);
    await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'MIGRATION_NOT_BACKUP_READY' || e.details?.code === 'TRIAL_READINESS_NOT_ACTUAL' || e.code === 'CONFLICT');
    assert.equal(fs.readFileSync(path.join(s.root, 'server', 'server.jar')).length > 0, true);
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'backup_ready');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});


test('post-commit postcheck failure does NOT restore old live (DB committed; fail-closed divergence)', async () => {
  const s = await seed('exec-postcommit', 36906);
  try {
    const candidateSha = s.candidateSha;
    const oldSha = sha(fs.readFileSync(path.join(s.root, 'server', 'server.jar')));
    const realCommit = s.executor.commit;
    s.executor.commit = {
      commit(args) {
        const out = realCommit.commit(args);
        // Simulate post-commit local tamper AFTER DB commit; executor's postcheck must detect.
        fs.chmodSync(path.join(s.root, 'server', 'server.jar'), 0o644);
        fs.appendFileSync(path.join(s.root, 'server', 'server.jar'), 'POSTCOMMIT-TAMPER');
        return out;
      },
    };
    await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'PUBLICATION_POSTCHECK_MISMATCH');
    const txn = s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid);
    assert.equal(txn.phase, 'receipt_committed');
    assert.equal(s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid).state, 'switched');
    const active = s.db.prepare("SELECT artifact_sha256 FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(s.instance.id);
    assert.equal(active.artifact_sha256, candidateSha);
    const liveSha = sha(fs.readFileSync(path.join(s.root, 'server', 'server.jar')));
    assert.notEqual(liveSha, oldSha, 'must not restore old after DB committed');
    assert.notEqual(liveSha, candidateSha, 'tampered live remains; recovery required');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('old receipt mismatch and candidate server ancestor symlink are rejected before intent/swap', async () => {
  {
    const s = await seed('exec-old-receipt', 36907);
    try {
      s.db.prepare('UPDATE instance_migration_txn SET old_receipt_id=? WHERE migration_id=?').run('99999999-9999-4999-8999-999999999999', s.mid);
      const oldLive = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
      let caught = null;
      try { await s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }); } catch (e) { caught = e; }
      assert.equal(['PUBLICATION_COMMIT_INCOMPATIBLE', 'ACTIVE_RECEIPT_LIVE_MISMATCH'].includes(caught?.details?.code), true);
      if (caught?.details?.code === 'PUBLICATION_COMMIT_INCOMPATIBLE') assert.equal(caught.details.findings.includes('OLD_RECEIPT_ID_MISMATCH'), true);
      assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), oldLive);
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'backup_ready');
      assert.equal(fs.existsSync(path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`)), false);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed('exec-ancestor-symlink', 36908);
    try {
      const candidateServer = path.join(s.candidateDir, 'server');
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-exec-outside-'));
      fs.renameSync(candidateServer, path.join(outside, 'server'));
      fs.symlinkSync(path.join(outside, 'server'), candidateServer);
      const oldLive = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
      await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'CANDIDATE_MISMATCH' || e.details?.code === 'CANDIDATE_PATH_UNSAFE');
      assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), oldLive);
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'backup_ready');
      fs.rmSync(outside, { recursive: true, force: true });
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});


test('late error after real DB commit leaves new live and committed DB unchanged (no rollback)', async () => {
  const s = await seed('exec-late-commit', 36909);
  try {
    const realCommit = s.executor.commit;
    s.executor.commit = {
      commit(args) {
        realCommit.commit(args);
        throw Object.assign(new Error('late-after-commit-error'), { code: 'TEST_LATE_COMMIT_ERROR' });
      },
    };
    await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.code === 'TEST_LATE_COMMIT_ERROR');
    assert.equal(sha(fs.readFileSync(path.join(s.root, 'server', 'server.jar'))), s.candidateSha, 'new candidate live remains');
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'receipt_committed');
    assert.equal(s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid).state, 'switched');
    assert.equal(s.db.prepare("SELECT artifact_sha256 FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(s.instance.id).artifact_sha256, s.candidateSha);
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('world-bearing core/version migration is blocked fail-closed before intent/swap; no silent JAR-only publish', async () => {
  const s = await seed('exec-world-gate', 36920);
  try {
    fs.mkdirSync(path.join(s.root, 'world'), { recursive: true });
    fs.writeFileSync(path.join(s.root, 'world', 'level.dat'), 'real-world-level');
    const before = {
      live: sha(fs.readFileSync(path.join(s.root, 'server', 'server.jar'))),
      candidate: fs.readFileSync(path.join(s.candidateDir, 'server', 'server.jar')),
      txn: { ...s.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(s.mid) },
      migration: { ...s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid) },
      active: s.db.prepare("SELECT id,artifact_sha256,status FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(s.instance.id),
      intentExists: fs.existsSync(path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`)),
    };
    await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'PUBLICATION_WORLD_TRANSACTION_REQUIRED');
    assert.equal(sha(fs.readFileSync(path.join(s.root, 'server', 'server.jar'))), before.live, 'live untouched');
    assert.deepEqual(fs.readFileSync(path.join(s.candidateDir, 'server', 'server.jar')), before.candidate, 'candidate untouched');
    assert.deepEqual({ ...s.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(s.mid) }, before.txn, 'journal unchanged');
    assert.deepEqual({ ...s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid) }, before.migration);
    assert.deepEqual(s.db.prepare("SELECT id,artifact_sha256,status FROM instance_core_receipt WHERE instance_id=? AND status='active'").get(s.instance.id), before.active);
    assert.equal(fs.existsSync(path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`)), before.intentExists, 'no intent');
    assert.equal(fs.existsSync(path.join(s.root, 'world', 'level.dat')), true, 'world untouched');
    console.log('ROUND48-WORLD-GATE ' + JSON.stringify({ code: 'PUBLICATION_WORLD_TRANSACTION_REQUIRED', worldBearing: true, coreOrVersionChange: true, published: false, switched: false }));
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('authoritative storage inventory world and inconsistent inventory are fail-closed before intent/swap', async () => {
  {
    const s = await seed('exec-storage-world', 36921);
    try {
      const nested = path.join(s.root, 'nested', 'custom');
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(path.join(nested, 'level.dat'), 'inventory-world');
      const now = Date.now();
      s.db.prepare(`INSERT INTO storage_worlds (id,instance_id,rel_path,level_name,data_version,version_name,level_fingerprint,status,first_seen_at_ms,last_seen_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run('world-r48-1', s.instance.id, 'nested/custom', 'custom', 3700, '1.21.4', sha('inventory'), 'active', now, now);
      await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'PUBLICATION_WORLD_TRANSACTION_REQUIRED');
      assert.equal(fs.existsSync(path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`)), false);
      assert.equal(fs.existsSync(path.join(s.root, 'nested', 'custom', 'level.dat')), true);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed('exec-inventory-unknown', 36922);
    try {
      const now = Date.now();
      // Active inventory row whose canonical world path/level.dat is missing:
      // absence must not be treated as "no world"; fail closed.
      s.db.prepare(`INSERT INTO storage_worlds (id,instance_id,rel_path,level_name,data_version,version_name,level_fingerprint,status,first_seen_at_ms,last_seen_at_ms)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run('world-r48-2', s.instance.id, 'missing-world', 'missing', 3700, '1.21.4', sha('missing'), 'active', now, now);
      await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'PUBLICATION_WORLD_TRANSACTION_REQUIRED');
      assert.equal(fs.existsSync(path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`)), false);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});


test('world-looking symlink/fifo and server.properties symlink/oversize are fail-closed unknown', async () => {
  {
    const s = await seed('exec-world-symlink', 36923);
    try {
      const external = path.join(s.dir, 'external-world');
      fs.mkdirSync(external); fs.writeFileSync(path.join(external, 'level.dat'), 'external');
      fs.rmdirSync(path.join(s.root, 'world'));
      fs.symlinkSync(external, path.join(s.root, 'world'));
      await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'PUBLICATION_WORLD_TRANSACTION_REQUIRED');
      assert.equal(fs.existsSync(path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`)), false);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed('exec-world-fifo', 36924);
    try {
      fs.rmdirSync(path.join(s.root, 'world'));
      execFileSync('mkfifo', [path.join(s.root, 'world')]);
      await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'PUBLICATION_WORLD_TRANSACTION_REQUIRED');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed('exec-props-symlink', 36925);
    try {
      const external = path.join(s.dir, 'external.properties');
      fs.writeFileSync(external, 'level-name=world\n');
      fs.symlinkSync(external, path.join(s.root, 'server.properties'));
      await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'PUBLICATION_WORLD_TRANSACTION_REQUIRED');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed('exec-props-oversize', 36926);
    try {
      fs.writeFileSync(path.join(s.root, 'server.properties'), 'x'.repeat(1024 * 1024 + 1));
      await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'PUBLICATION_WORLD_TRANSACTION_REQUIRED');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('real attested candidate: non-empty world only in candidate scratch is blocked; old live/world untouched', async () => {
  const s = await seed('exec-candidate-world', 36927);
  try {
    fs.mkdirSync(path.join(s.candidateDir, 'world'), { recursive: true });
    fs.writeFileSync(path.join(s.candidateDir, 'world', 'level.dat'), 'candidate-world-only');
    const liveBefore = sha(fs.readFileSync(path.join(s.root, 'server', 'server.jar')));
    const txnBefore = { ...s.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(s.mid) };
    await assert.rejects(() => s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === 'PUBLICATION_WORLD_TRANSACTION_REQUIRED');
    assert.equal(fs.existsSync(path.join(s.dir, 'migration-publication-intent', `${s.mid}.json`)), false);
    assert.equal(sha(fs.readFileSync(path.join(s.root, 'server', 'server.jar'))), liveBefore);
    assert.deepEqual({ ...s.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(s.mid) }, txnBefore);
    assert.equal(fs.existsSync(path.join(s.candidateDir, 'world', 'level.dat')), true);
    console.log('ROUND48-CANDIDATE-WORLD-GATE ' + JSON.stringify({ candidateWorld: true, oldWorldFiles: 0, rejected: true, published: false }));
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('normal empty-world + bounded server.properties/owner.json metadata passes gate; publish allowed (no route wiring)', async () => {
  const s = await seed('exec-normal-empty-world', 36928);
  try {
    fs.writeFileSync(path.join(s.root, 'server.properties'), 'level-name=world\n');
    fs.writeFileSync(path.join(s.candidateDir, 'owner.json'), JSON.stringify({ owner: 'migration-candidate-prepare/2', migrationId: s.mid }) + '\n');
    const out = await s.executor.execute({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(out.status, 'published');
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'receipt_committed');
    assert.equal(s.db.prepare('SELECT mc_version FROM instance WHERE id=?').get(s.instance.id).mc_version, '1.21.5');
    // Empty skeleton world has no level.dat; normal no-world remains, not promoted/changed.
    assert.deepEqual(fs.readdirSync(path.join(s.root, 'world')), []);
    console.log('ROUND48-NORMAL-EMPTY-WORLD ' + JSON.stringify({ serverProperties: true, ownerJson: true, emptyWorld: true, published: true, routeWired: false }));
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});
