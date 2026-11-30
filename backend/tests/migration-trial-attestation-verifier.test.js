import test from 'node:test';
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
import { verifyExistingTrialAttestation } from '../runtime/migration-trial-attestation-verifier.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (s) => createHash('sha256').update(s).digest('hex');
async function seed({ readyKind = 'mc-ready' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r103-attest-'));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name: 'trial', mcVersion: '1.21.4', core: 'paper', port: 36501 });
  const locks = new InstanceLocks({ db, bootId: 'r103-boot' });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'op-trial-1' });
  const mid = '01a00000-0000-7000-8000-00000000e103';
  const now = Date.now(); const artifactSha = sha('candidate-jar');
  db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, instance.id, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', path.join(dir, 'candidate'), null, null, now, now);
  // Controlled fixture, not upgraded to real game evidence.
  const snapshot = { schemaVersion: 1, runtimeId: 'rt21', bindingId: 'binding-1', absPath: '/secret/java/bin/java', vendor: 'Eclipse Adoptium', version: '21.0.13', arch: 'arm64', runtimeSha256: sha('runtime') };
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, provider, target_core, target_version, artifact_sha256, artifact_size,
     candidate_jar_sha256, old_receipt_id, operation_id, java_runtime_id, java_snapshot_json,
     backup_manifest_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, 'candidate_ready', 'paper', 'paper', '1.21.5', artifactSha, 13, artifactSha, 'old-receipt', 'op-trial-1', 'rt21', JSON.stringify(snapshot), JSON.stringify({ scratchId: mid }), now, now);
  const evidence = {
    evidenceId: 'evidence-1', evidenceSha256: sha('evidence-log'), migrationId: mid, instanceId: instance.id, operationId: 'op-trial-1',
    candidate: { sha256: artifactSha, fileSha256: artifactSha, size: 13, cwdId: mid },
    runtime: { runtimeId: 'rt21', version: '21.0.13', snapshot },
    process: { runId: 'run-1', bootId: 'boot-1', pid: 4242, startedAtMs: now - 5000, cwdOwned: true, cwdId: mid },
    port: { id: 'port-run-1', port: 40050, loopback: true },
    readiness: { kind: readyKind, source: 'server-stdout', levelReady: true, observedAtMs: now - 1000 },
  };
  const svc = new MigrationTrialAttestation({ db, locks, resolveTrialEvidence: async () => evidence });
  await svc.record({ migrationId: mid, evidenceId: 'evidence-1', lockToken: lock.ownerToken });
  db.prepare("UPDATE instance_migration SET trial_state='passed',trial_quality='mc-ready',trial_pid=NULL WHERE id=?").run(mid);
  return { dir, db, instance, mid, artifactSha, snapshot, evidence };
}
function cleanup(s) { try { s.db.close(); } catch { /* ignore */ } fs.rmSync(s.dir, { recursive: true, force: true }); }
const expected = (s) => ({ instanceId: s.instance.id, artifactSha256: s.artifactSha, artifactSize: 13, operationId: 'op-trial-1', port: 40050 });

test('read-only verifier returns sanitized existing attestation tied to migration/txn/runtime/artifact/port', async () => {
  const s = await seed();
  try {
    const out = verifyExistingTrialAttestation({ db: s.db, migrationId: s.mid, expected: expected(s) });
    assert.equal(out.status, 'trial_attestation_verified');
    assert.equal(out.migrationId, s.mid); assert.equal(out.instanceId, s.instance.id); assert.equal(out.attestationId, 'evidence-1');
    assert.equal(out.artifactSha256, s.artifactSha); assert.equal(out.artifactSize, 13);
    assert.equal(out.runtimeSnapshotDigest, `sha256:${sha(JSON.stringify(s.snapshot))}`);
    assert.deepEqual(out.runtime, { vendor: 'Eclipse Adoptium', version: '21.0.13', arch: 'arm64' });
    assert.equal('runtimeSnapshot' in out, false); assert.equal('runtimeSnapshotSha256' in out, false);
    assert.equal(JSON.stringify(out).includes('/secret/java'), false); assert.equal(JSON.stringify(out).includes('absPath'), false);
    assert.equal(out.port, 40050); assert.equal(out.loopback, true); assert.equal(out.readyKind, 'mc-ready');
    assert.equal(out.trialState, 'passed'); assert.equal(out.trialQuality, 'mc-ready'); assert.equal(out.txnPhase, 'trial_attested');
    assert.equal(out.noWrites, true); assert.equal(out.authorization, false); assert.equal(out.publicationAuthorized, false);
  } finally { cleanup(s); }
});

test('rejects fixture/process-ready, artifact, trial, txn, runtime snapshot, port/loopback, migration state, missing attestation', async () => {
  const cases = [
    [(s) => s.db.prepare("UPDATE instance_migration_trial_attestation SET ready_kind='process-ready' WHERE migration_id=?").run(s.mid), 'TRIAL_ATTESTATION_READY_KIND_INVALID'],
    [(s) => s.db.prepare("UPDATE instance_migration SET trial_quality='process-ready' WHERE id=?").run(s.mid), 'TRIAL_ATTESTATION_TRIAL_NOT_REAL'],
    [(s) => s.db.prepare("UPDATE instance_migration_trial_attestation SET artifact_sha256=?,candidate_jar_sha256=? WHERE migration_id=?").run('a'.repeat(64), 'a'.repeat(64), s.mid), 'TRIAL_ATTESTATION_ARTIFACT_MISMATCH'],
    [(s) => s.db.prepare("UPDATE instance_migration_txn SET phase='candidate_ready' WHERE migration_id=?").run(s.mid), 'TRIAL_ATTESTATION_TXN_PHASE_INVALID'],
    [(s) => s.db.prepare("UPDATE instance_migration_trial_attestation SET runtime_snapshot_json=? WHERE migration_id=?").run(JSON.stringify({ id: 'other' }), s.mid), 'TRIAL_ATTESTATION_SNAPSHOT_MISMATCH'],
    [(s) => s.db.prepare("UPDATE instance_migration_trial_attestation SET port=25565 WHERE migration_id=?").run(s.mid), 'TRIAL_ATTESTATION_PORT_INVALID'],
    [(s) => s.db.prepare("UPDATE instance_migration_trial_attestation SET loopback=0 WHERE migration_id=?").run(s.mid), 'TRIAL_ATTESTATION_LOOPBACK_INVALID'],
    [(s) => s.db.prepare("UPDATE instance_migration SET state='switched' WHERE id=?").run(s.mid), 'TRIAL_ATTESTATION_MIGRATION_NOT_PREPARED'],
    [(s) => s.db.prepare("DELETE FROM instance_migration_trial_attestation WHERE migration_id=?").run(s.mid), 'TRIAL_ATTESTATION_MISSING'],
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const s = await seed();
    try {
      const [mutate, code] = cases[i]; mutate(s);
      let caught = null;
      try { verifyExistingTrialAttestation({ db: s.db, migrationId: s.mid, expected: expected(s) }); } catch (e) { caught = e; }
      assert.equal(caught?.code, code, `case ${i}: expected ${code}, got ${caught?.code ?? caught?.message}`);
    } finally { cleanup(s); }
  }
});

test('rejects expected artifact/operation/port/runtime mismatches and schema malformed expected', async () => {
  const s = await seed();
  try {
    assert.throws(() => verifyExistingTrialAttestation({ db: s.db, migrationId: s.mid, expected: { ...expected(s), artifactSha256: 'b'.repeat(64) } }), (e) => e.code === 'TRIAL_ATTESTATION_EXPECTED_ARTIFACT_MISMATCH');
    assert.throws(() => verifyExistingTrialAttestation({ db: s.db, migrationId: s.mid, expected: { ...expected(s), artifactSize: 14 } }), (e) => e.code === 'TRIAL_ATTESTATION_EXPECTED_SIZE_MISMATCH');
    assert.throws(() => verifyExistingTrialAttestation({ db: s.db, migrationId: s.mid, expected: { ...expected(s), operationId: 'other-op' } }), (e) => e.code === 'TRIAL_ATTESTATION_OPERATION_MISMATCH');
    assert.throws(() => verifyExistingTrialAttestation({ db: s.db, migrationId: s.mid, expected: { ...expected(s), port: 40051 } }), (e) => e.code === 'TRIAL_ATTESTATION_EXPECTED_PORT_MISMATCH');
    assert.throws(() => verifyExistingTrialAttestation({ db: s.db, migrationId: s.mid, expected: { ...expected(s), artifactSize: 0 } }), (e) => e.code === 'TRIAL_ATTESTATION_SCHEMA_INVALID');
  } finally { cleanup(s); }
});
