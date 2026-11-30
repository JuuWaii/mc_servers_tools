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
import { MigrationService } from '../runtime/migration-service.js';
import { MigrationTrialAttestation } from '../runtime/migration-trial-attestation.js';
import { createMigrationTrialEvidenceBroker } from '../runtime/migration-trial-evidence-broker.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');
function minimalService() { return new MigrationService({ db: {}, instances: {}, bindings: {}, audit: {}, bus: {}, dataDir: '/tmp' }); }
// Controlled fixture: a fake executable emits exact server-stdout mc-ready and
// lets MigrationService's own #private trialWithEvidence observe it. No public
// evidence map is touched; no fixture DTO is injected as trusted evidence.
async function trialFixture() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r104-broker-')));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name: 'trial', mcVersion: '1.21.4', core: 'paper', port: 36501 });
  const mid = '01a00000-0000-7000-8000-00000000e104';
  const candidateDir = path.join(dir, 'migration-staging', mid);
  fs.mkdirSync(path.join(candidateDir, 'server'), { recursive: true, mode: 0o700 });
  const jarPath = path.join(candidateDir, 'server', 'server.jar');
  fs.writeFileSync(jarPath, 'fake-candidate-jar', { mode: 0o444 });
  const jarData = fs.readFileSync(jarPath); const artifactSha = sha(jarData); const artifactSize = jarData.length;
  const javaPath = path.join(dir, 'fake-java');
  fs.writeFileSync(javaPath, '#!/bin/sh\nprintf \'[12:00:00 INFO]: Done (0.1s)! For help, type "help"\\n\'\nread _\nexit 0\n', { mode: 0o755 });
  const javaData = fs.readFileSync(javaPath); const javaSha = sha(javaData);
  const binding = { id: 'binding-1', runtimeId: 'rt21', resolvedAbsPath: javaPath, resolvedVendor: 'Eclipse Adoptium', resolvedVersion: '21.0.13', resolvedArch: 'arm64', checksum: javaSha };
  const snapshot = { runtimeId: 'rt21', bindingId: 'binding-1', absPath: javaPath, runtimeSha256: javaSha, version: '21.0.13', vendor: 'Eclipse Adoptium', arch: 'arm64' };
  const now = Date.now();
  db.prepare(`INSERT INTO instance_migration
    (id, instance_id, from_mc_version, from_core, from_core_version, to_mc_version, to_core, to_core_version,
     state, candidate_dir, backup_dir, compatibility_json, artifact_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, instance.id, '1.21.4', 'paper', '1.21.4', '1.21.5', 'paper', '1.21.5', 'prepared', candidateDir, null, null, JSON.stringify({ sha256: artifactSha, size: artifactSize }), now, now);
  db.prepare(`INSERT INTO instance_migration_txn
    (migration_id, phase, provider, target_core, target_version, artifact_sha256, artifact_size,
     candidate_jar_sha256, old_receipt_id, operation_id, java_runtime_id, java_snapshot_json,
     backup_manifest_json, created_at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, 'candidate_ready', 'paper', 'paper', '1.21.5', artifactSha, artifactSize, artifactSha, 'old-receipt', 'op-broker-1', 'rt21', JSON.stringify(snapshot), null, now, now);
  const locks = new InstanceLocks({ db, bootId: 'r104-broker' });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'op-broker-1' });
  const service = new MigrationService({ db, instances, bindings: { activeForInstance: () => binding }, audit, bus, dataDir: dir, locks });
  const trial = await service.trialWithEvidence({ instanceId: instance.id, migrationId: mid, lockToken: lock.ownerToken, input: { eulaAccepted: true, trustJar: true, holdMs: 50, readyTimeoutMs: 5000 } });
  const observer = service.getTrialEvidenceObserver();
  const evidence = observer.readSameProcessEvidence({ migrationId: mid });
  return { dir, db, instance, locks, lock, mid, service, trial, evidence };
}
function cleanup(s) { try { s.db.close(); } catch { /* ignore */ } fs.rmSync(s.dir, { recursive: true, force: true }); }

test('hardened broker only uses captured MigrationService prototype/private evidence; observer/DTO spoof rejected', async () => {
  const service = minimalService();
  const broker = createMigrationTrialEvidenceBroker({ migrationService: service });
  const fake = Object.freeze({ service, readSameProcessEvidence: async () => ({ evidenceId: 'fake', migrationId: 'm1' }) });
  await assert.rejects(() => broker.captureTrialEvidence({ observer: fake, migrationId: 'm1' }), (e) => e.code === 'TRIAL_BROKER_SCHEMA_INVALID');
  service.getTrialEvidenceObserver = () => fake;
  service.readSameProcessEvidence = () => ({ evidenceId: 'fake', migrationId: 'm1' });
  await assert.rejects(() => broker.captureTrialEvidence({ migrationId: 'm1' }), (e) => e.code === 'TRIAL_BROKER_EVIDENCE_INVALID');
  assert.throws(() => createMigrationTrialEvidenceBroker({ migrationService: { getTrialEvidenceObserver() {} } }), (e) => e.code === 'TRIAL_BROKER_FIXED_SERVICE_REQUIRED');
});

test('broker real path: trialWithEvidence private observation -> capability -> once-use resolver -> recorder', async () => {
  const s = await trialFixture();
  try {
    assert.equal(s.trial.status, 'trial_evidence_captured');
    assert.equal(s.evidence.evidenceId, s.trial.evidenceId);
    const broker = createMigrationTrialEvidenceBroker({ migrationService: s.service });
    const captured = await broker.captureTrialEvidence({ migrationId: s.mid });
    assert.equal(captured.evidenceId, s.trial.evidenceId);
    const resolved = broker.resolve(captured.capability);
    assert.equal(resolved.evidenceId, s.trial.evidenceId);
    assert.equal(Object.isFrozen(resolved), true);
    assert.throws(() => broker.resolve(captured.evidenceId), (e) => e.code === 'TRIAL_BROKER_EVIDENCE_NOT_FOUND');
  } finally { cleanup(s); }
});

test('broker resolver feeds existing MigrationTrialAttestation recorder unchanged', async () => {
  const s = await trialFixture();
  try {
    const broker = createMigrationTrialEvidenceBroker({ migrationService: s.service });
    const captured = await broker.captureTrialEvidence({ migrationId: s.mid });
    const recorder = new MigrationTrialAttestation({ db: s.db, locks: s.locks, resolveTrialEvidence: broker.resolve });
    const out = await recorder.record({ migrationId: s.mid, evidenceId: captured.evidenceId, lockToken: s.lock.ownerToken });
    assert.equal(out.status, 'trial_attested'); assert.equal(out.attestationId, s.trial.evidenceId);
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration_trial_attestation').get().c, 1);
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'trial_attested');
    assert.throws(() => broker.resolve(captured.evidenceId), (e) => e.code === 'TRIAL_BROKER_EVIDENCE_NOT_FOUND');
  } finally { cleanup(s); }
});
