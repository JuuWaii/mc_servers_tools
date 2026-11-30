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
import { InstanceLocks } from '../runtime/instance-locks.js';
import { MigrationTrialAttestation } from '../runtime/migration-trial-attestation.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (s) => createHash('sha256').update(s).digest('hex');

async function seed() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r58-attest-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db);
  const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name: 'trial', mcVersion: '1.21.4', core: 'paper', port: 36501 });
  const locks = new InstanceLocks({ db, bootId: 'attest-boot' });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'op-trial-1' });
  const mid = '01a00000-0000-7000-8000-00000000e001';
  const now = Date.now();
  const artifactSha = sha('candidate-jar');
  db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, instance.id, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', path.join(dir, 'candidate'), null, null, now, now,
  );
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, provider, target_core, target_version, artifact_sha256, artifact_size,
     candidate_jar_sha256, old_receipt_id, operation_id, java_runtime_id, java_snapshot_json,
     backup_manifest_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    mid, 'candidate_ready', 'paper', 'paper', '1.21.5', artifactSha, 13, artifactSha, 'old-receipt', 'op-trial-1', 'rt21', '{"id":"rt21"}',
    JSON.stringify({ scratchId: mid }), now, now,
  );
  const evidence = {
    evidenceId: 'evidence-1', evidenceSha256: sha('evidence-log'),
    migrationId: mid, instanceId: instance.id, operationId: 'op-trial-1',
    candidate: { sha256: artifactSha, fileSha256: artifactSha, size: 13, cwdId: mid },
    runtime: { runtimeId: 'rt21', version: '21.0.13', snapshot: { id: 'rt21' } },
    process: { runId: 'run-1', bootId: 'boot-1', pid: 4242, startedAtMs: now - 5000, cwdOwned: true, cwdId: mid },
    port: { id: 'port-run-1', port: 40050, loopback: true },
    readiness: { kind: 'mc-ready', source: 'server-stdout', levelReady: true, observedAtMs: now - 1000 },
  };
  return { dir, db, instance, instanceService, locks, lockToken: lock.ownerToken, mid, artifactSha, evidence, now };
}

function make(db, evidence = null, locks = null) { return new MigrationTrialAttestation({ db, locks, resolveTrialEvidence: evidence ? async () => evidence : null }); }

test('no real observer => every attestation denied, zero writes', async () => {
  const s = await seed();
  try {
    const svc = make(s.db, null, s.locks);
    await assert.rejects(() => svc.record({ migrationId: s.mid, evidenceId: 'evidence-1', lockToken: s.lockToken }), (e) => e.details?.code === 'TRIAL_OBSERVER_UNAVAILABLE');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration_trial_attestation').get().c, 0);
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'candidate_ready');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

// This is a controlled fixture exercising DB validation/CAS only. It is NOT a
// production observer and must not be treated as real game evidence.
test('fixture test trust: valid evidence binds once, CAS to trial_attested, no switch/receipt', async () => {
  const s = await seed();
  try {
    const svc = make(s.db, s.evidence, s.locks);
    const out = await svc.record({ migrationId: s.mid, evidenceId: 'evidence-1', lockToken: s.lockToken });
    assert.equal(out.status, 'trial_attested');
    assert.equal(out.attestationId, 'evidence-1');
    assert.equal(s.db.prepare('SELECT phase,trial_attestation_id FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'trial_attested');
    assert.equal(s.db.prepare('SELECT phase,trial_attestation_id FROM instance_migration_txn WHERE migration_id=?').get(s.mid).trial_attestation_id, 'evidence-1');
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration_trial_attestation').get().c, 1);
    assert.equal(s.db.prepare('SELECT state FROM instance_migration WHERE id=?').get(s.mid).state, 'prepared');
    assert.equal(s.db.prepare("SELECT count(*) c FROM instance_core_receipt").get().c, 0);
    // one-use CAS: replay denied by contract and by journal phase
    await assert.rejects(() => svc.record({ migrationId: s.mid, evidenceId: 'evidence-1', lockToken: s.lockToken }), (e) => e.details?.code === 'TRIAL_ALREADY_ATTESTED' || e.details?.code === 'MIGRATION_NOT_CANDIDATE_READY');
  } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('reject fixture/process-ready, stale, foreign ids/runtime/candidate/port/cwd/process evidence', async () => {
  const mutations = [
    [(e) => ({ ...e, readiness: { ...e.readiness, kind: 'process-ready', source: 'fixture' } }), 'TRIAL_READINESS_NOT_ACTUAL'],
    [(e) => ({ ...e, process: { ...e.process, startedAtMs: 0 }, readiness: { ...e.readiness, observedAtMs: 1 } }), 'TRIAL_EVIDENCE_STALE'],
    [(e) => ({ ...e, migrationId: 'foreign-migration' }), 'TRIAL_FOREIGN_MIGRATION'],
    [(e) => ({ ...e, instanceId: 'foreign-instance' }), 'TRIAL_FOREIGN_INSTANCE'],
    [(e) => ({ ...e, operationId: 'foreign-op' }), 'TRIAL_OPERATION_MISMATCH'],
    [(e) => ({ ...e, candidate: { ...e.candidate, sha256: 'a'.repeat(64) } }), 'TRIAL_CANDIDATE_HASH_MISMATCH'],
    [(e) => ({ ...e, runtime: { ...e.runtime, runtimeId: 'rt-other' } }), 'TRIAL_RUNTIME_NOT_CONFIGURED'],
    [(e) => ({ ...e, candidate: { ...e.candidate, cwdId: 'not-owned' } }), 'TRIAL_CWD_NOT_OWNED'],
    [(e) => ({ ...e, process: { ...e.process, cwdOwned: false } }), 'TRIAL_CWD_NOT_OWNED'],
    [(e) => ({ ...e, port: { ...e.port, port: 25565 } }), 'TRIAL_PORT_INVALID'],
  ];
  for (const [index, [mutate, code]] of mutations.entries()) {
    const s = await seed();
    try {
      const svc = make(s.db, mutate(s.evidence), s.locks);
      let caught = null;
      try { await svc.record({ migrationId: s.mid, evidenceId: 'evidence-1', lockToken: s.lockToken }); } catch (e) { caught = e; }
      assert.equal(caught?.details?.code, code, `case ${index}: expected ${code}, got ${caught?.details?.code ?? caught?.message}`);
      assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration_trial_attestation').get().c, 0, code);
      assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'candidate_ready');
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});

test('reject missing journal runtime/snapshot and snapshot divergence before any attestation', async () => {
  {
    const s = await seed();
    try {
      s.db.prepare('UPDATE instance_migration_txn SET java_runtime_id=NULL WHERE migration_id=?').run(s.mid);
      const svc = make(s.db, s.evidence, s.locks);
      await assert.rejects(() => svc.record({ migrationId: s.mid, evidenceId: 'evidence-1', lockToken: s.lockToken }), (e) => e.details?.code === 'TRIAL_RUNTIME_NOT_CONFIGURED');
      assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration_trial_attestation').get().c, 0);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
  {
    const s = await seed();
    try {
      const svc = make(s.db, { ...s.evidence, runtime: { ...s.evidence.runtime, snapshot: { id: 'other' } } }, s.locks);
      await assert.rejects(() => svc.record({ migrationId: s.mid, evidenceId: 'evidence-1', lockToken: s.lockToken }), (e) => e.details?.code === 'TRIAL_RUNTIME_SNAPSHOT_MISMATCH');
      assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration_trial_attestation').get().c, 0);
    } finally { s.db.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
  }
});
