import { test } from 'node:test';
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
import { MigrationBackupPrepare } from '../runtime/migration-backup-prepare.js';
import { MigrationBackupVerifier } from '../runtime/migration-backup-verifier.js';
import { MigrationPublicationPlanner } from '../runtime/migration-publication-plan.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');

async function seed(name, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r21-plan-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name, mcVersion: '1.21.4', core: 'paper', port });
  const root = instance.isolation.rootDir;
  const locks = new InstanceLocks({ db, bootId: `plan-${port}` });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: `op-${port}` });
  const receipts = new CoreReceiptStore({ db, locks, allowTestInsert: true });
  const oldBytes = Buffer.from(`old-jar-${name}`);
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server', 'server.jar'), oldBytes);
  fs.writeFileSync(path.join(root, '.mc-core.json'), `{"name":"${name}"}\n`);
  const old = receipts.recordFixture({
    instanceId: instance.id, source: 'paper', instanceCore: 'paper', gameVersion: '1.21.4',
    artifactSha256: sha(oldBytes), artifactSize: oldBytes.length,
    artifactSourceUrl: 'https://fill-data.papermc.io/v1/objects/5ee4f542f628a14c644410b08c94ea42e772ef4d29fe92973636b6813d4eaffc/paper-1.21.4-232.jar',
  });
  const mid = `01a00000-0000-7000-8000-${String(port).padStart(12, '0')}`;
  const attId = `eval-plan-${port}`;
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
     candidate_jar_sha256, old_receipt_id, operation_id, trial_attestation_id, java_runtime_id,
     created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, 'trial_attested', 'paper', 'paper', '1.21.5', candidateSha, candidateBytes.length,
    candidateSha, old.receiptId, `op-${port}`, attId, 'rt21', now, now,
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
  const verifier = new MigrationBackupVerifier({ db, instances, receipts, locks, dataDir: dir });
  const planner = new MigrationPublicationPlanner({ db, instances, receipts, locks, dataDir: dir, verifier });
  return { dir, db, instance, instanceService, receipts, locks, lockToken: lock.ownerToken, old, mid, root, candidateDir, candidateBytes, verifier, planner };
}

test('planner returns trusted in-memory plan without state writes', async () => {
  const s = await seed('plan-a', 36801);
  try {
    const beforeTx = s.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(s.mid);
    const beforeMig = s.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(s.mid);
    const beforeLive = fs.readFileSync(path.join(s.root, 'server', 'server.jar'));
    const plan = await s.planner.plan({ migrationId: s.mid, lockToken: s.lockToken });
    assert.equal(plan.status, 'planned');
    assert.equal(s.planner.isTrusted(plan), true);
    assert.equal(plan.from.receiptId, s.old.receiptId);
    assert.equal(plan.to.candidateSha256, sha(s.candidateBytes));
    assert.equal(plan.steps.some((x) => x.kind === 'promote_candidate' && x.applies === false), true);
    assert.equal(JSON.stringify(plan).includes('/Users/'), false);
    assert.deepEqual(s.db.prepare('SELECT * FROM instance_migration_txn WHERE migration_id=?').get(s.mid), beforeTx);
    assert.deepEqual(s.db.prepare('SELECT * FROM instance_migration WHERE id=?').get(s.mid), beforeMig);
    assert.deepEqual(fs.readFileSync(path.join(s.root, 'server', 'server.jar')), beforeLive);
    assert.equal(s.planner.isTrusted({ status: 'planned' }), false);
    assert.equal(Object.isFrozen(plan.from), true);
    assert.equal(Object.isFrozen(plan.to), true);
    assert.equal(Object.isFrozen(plan.digests), true);
    assert.equal(Object.isFrozen(plan.steps), true);
    assert.equal(Object.isFrozen(plan.steps[0]), true);
    assert.throws(() => { plan.from.core = 'tampered'; }, TypeError);
    assert.throws(() => { plan.steps[0].kind = 'tampered'; }, TypeError);
    assert.equal('trustedPlans' in s.planner, false, 'internal WeakSet must be private');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('unclosed journal/migration/operation/process states are rejected without writes', async () => {
  const cases = [
    [(s) => s.db.prepare("UPDATE instance_migration_txn SET phase='candidate_ready' WHERE migration_id=?").run(s.mid), 'MIGRATION_STATE_UNCLOSED'],
    [(s) => s.db.prepare("UPDATE instance_migration SET state='switched' WHERE id=?").run(s.mid), 'MIGRATION_STATE_UNCLOSED'],
    [(s) => s.db.prepare(`INSERT INTO operation (id,kind,instance_id,state,cancellable,created_at_ms,updated_at_ms)
      VALUES ('op-active', 'migration', ?, 'running', 1, ?, ?)`).run(s.instance.id, Date.now(), Date.now()), 'OPERATION_STATE_UNCLOSED'],
    [(s) => s.db.prepare(`INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms)
      VALUES (?,?,?,?,?)`).run(s.instance.id, 99999, 'tok', '/x/java', Date.now()), 'INSTANCE_PROCESS_PRESENT'],
  ];
  for (const [mutate, code] of cases) {
    const s = await seed('plan-reject', 36802);
    try {
      mutate(s);
      const before = s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid);
      await assert.rejects(() => s.planner.plan({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === code, code);
      assert.deepEqual(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid), before);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('metamorphic corruption: each old/new/backup artifact rejects; second isolated instance unaffected', async () => {
  const a = await seed('plan-a2', 36803);
  const b = await seed('plan-b2', 36804);
  try {
    const planB = await b.planner.plan({ migrationId: b.mid, lockToken: b.lockToken });
    assert.equal(planB.status, 'planned');
    const mutations = [
      [(s) => fs.appendFileSync(path.join(s.root, 'server', 'server.jar'), 'x'), 'LIVE_JAR_MISMATCH'],
      [(s) => { const f = path.join(s.dir, 'migration-backup', s.mid, 'server', 'server.jar'); fs.chmodSync(f, 0o644); fs.appendFileSync(f, 'x'); }, 'BACKUP_JAR_MISMATCH'],
      [(s) => fs.appendFileSync(path.join(s.candidateDir, 'server', 'server.jar'), 'x'), 'CANDIDATE_MISMATCH'],
      [(s) => s.db.prepare('UPDATE instance_core_receipt SET artifact_sha256=? WHERE id=?').run('a'.repeat(64), s.old.receiptId), 'LIVE_RECEIPT_MISMATCH'],
    ];
    for (const [mutate, code] of mutations) {
      const s = await seed('plan-meta', 36805);
      try {
        mutate(s);
        await assert.rejects(() => s.planner.plan({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === code, code);
        assert.equal((await b.planner.plan({ migrationId: b.mid, lockToken: b.lockToken })).status, 'planned');
      } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
    }
    assert.equal((await a.planner.plan({ migrationId: a.mid, lockToken: a.lockToken })).status, 'planned');
  } finally {
    a.db.close(); b.db.close(); fs.rmSync(a.dir, { recursive: true, force: true }); fs.rmSync(b.dir, { recursive: true, force: true });
  }
});

test('state mutation during async verifier is caught by post-await recheck (no TOCTOU plan)', async () => {
  for (const [kind, code] of [
    ['operation', 'OPERATION_STATE_UNCLOSED'],
    ['process', 'INSTANCE_PROCESS_PRESENT'],
  ]) {
    const s = await seed(`plan-toctou-${kind}`, 36806);
    try {
      const real = s.verifier;
      const wrapper = {
        async verify(args) {
          const verified = await real.verify(args);
          if (kind === 'operation') {
            s.db.prepare(`INSERT INTO operation (id,kind,instance_id,state,cancellable,created_at_ms,updated_at_ms)
              VALUES ('op-toctou', 'migration', ?, 'running', 1, ?, ?)`).run(s.instance.id, Date.now(), Date.now());
          } else {
            s.db.prepare(`INSERT INTO instance_process (instance_id,pid,start_token,bound_java_path,started_at_ms)
              VALUES (?,?,?,?,?)`).run(s.instance.id, 99998, 'tok', '/x/java', Date.now());
          }
          return verified;
        },
        isTrusted: (v) => real.isTrusted(v),
        assertFresh: (v, opts) => real.assertFresh(v, opts),
      };
      const planner = new MigrationPublicationPlanner({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, verifier: wrapper });
      await assert.rejects(() => planner.plan({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === code, code);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});


test('verifier-await mutation of migration target/manifest is rejected by full post-await identity recheck', async () => {
  for (const [kind, mutate, code] of [
    ['target', (s) => s.db.prepare("UPDATE instance_migration SET to_mc_version='9.9.9' WHERE id=?").run(s.mid), 'MIGRATION_IDENTITY_CHANGED'],
    ['manifest', (s) => s.db.prepare("UPDATE instance_migration_txn SET backup_manifest_json=json_set(backup_manifest_json, '$.oldJarSha256', ?) WHERE migration_id=?").run('a'.repeat(64), s.mid), 'MIGRATION_IDENTITY_CHANGED'],
    ['instance', (s) => s.db.prepare("UPDATE instance SET core_version='changed' WHERE id=?").run(s.instance.id), 'MIGRATION_IDENTITY_CHANGED'],
    ['runtime', (s) => s.db.prepare("UPDATE instance_migration_txn SET java_runtime_id='rt-other' WHERE migration_id=?").run(s.mid), 'MIGRATION_IDENTITY_CHANGED'],
    ['attestation', (s) => s.db.prepare("UPDATE instance_migration_trial_attestation SET evidence_sha256=? WHERE migration_id=?").run('b'.repeat(64), s.mid), 'MIGRATION_IDENTITY_CHANGED'],
  ]) {
    const s = await seed(`plan-identity-${kind}`, 36807);
    try {
      const real = s.verifier;
      const wrapper = {
        async verify(args) { const v = await real.verify(args); mutate(s); return v; },
        isTrusted: (v) => real.isTrusted(v),
        assertFresh: (v, opts) => real.assertFresh(v, opts),
      };
      const planner = new MigrationPublicationPlanner({ db: s.db, instances: s.instanceService.instances, receipts: s.receipts, locks: s.locks, dataDir: s.dir, verifier: wrapper });
      await assert.rejects(() => planner.plan({ migrationId: s.mid, lockToken: s.lockToken }), (e) => e.details?.code === code, kind);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});
