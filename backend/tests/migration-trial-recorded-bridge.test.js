import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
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
import { stopTimeout } from '../runtime/stop-attempt.js';
import { recordObservedMigrationTrial, assertObservedMigrationTrialReceipt } from '../runtime/migration-trial-recorded-bridge.js';

const MIGRATIONS = fileURLToPath(new URL('../db/migrations/', import.meta.url));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const ready = 'printf \'[12:00:00 INFO]: Done (0.1s)! For help, type "help"\\n\'';
async function prepareTrial({ withGeneration = false, script = ready + '\nread _\nexit 0' } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mc001-r105-bridge-')));
  const db = openDatabase(path.join(dir, 'data', 'mc001.sqlite'), MIGRATIONS);
  const bus = new EventBus({ bufferSize: 10 });
  const instances = new InstanceRepository(db); const audit = new AuditRepository(db);
  const instanceService = new InstanceService({ instances, audit, bus, dataDir: dir });
  const instance = instanceService.create({ name: 'trial', mcVersion: '1.21.4', core: 'paper', port: 36501 });
  const mid = '01a00000-0000-7000-8000-00000000e105';
  const generationNonce = '01a00000-0000-7000-8000-000000000077';
  const candidateDir = withGeneration ? path.join(dir, 'generation-staging', instance.id, generationNonce) : path.join(dir, 'migration-staging', mid);
  fs.mkdirSync(path.join(candidateDir, 'server'), { recursive: true, mode: 0o700 });
  const jar = path.join(candidateDir, 'server', 'server.jar'); fs.writeFileSync(jar, 'fake-candidate-jar', { mode: 0o444 });
  const jarData = fs.readFileSync(jar); const artifactSha = sha(jarData); const artifactSize = jarData.length;
  const javaPath = path.join(dir, 'fake-java');
  fs.writeFileSync(javaPath, '#!/bin/sh\n' + script + '\n', { mode: 0o755 });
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
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mid, 'candidate_ready', 'paper', 'paper', '1.21.5', artifactSha, artifactSize, artifactSha, 'old-receipt', 'op-trial-1', 'rt21', JSON.stringify(snapshot), null, now, now);
  const locks = new InstanceLocks({ db, bootId: 'r105-bridge' });
  const lock = await locks.acquire(instance.id, { purpose: 'core-write', operationId: 'op-trial-1' });
  const service = new MigrationService({ db, instances, bindings: { activeForInstance: () => binding }, audit, bus, dataDir: dir, locks });
  const run = () => service.trialWithEvidence({ instanceId: instance.id, migrationId: mid, lockToken: lock.ownerToken, generationNonce: withGeneration ? generationNonce : null, input: { eulaAccepted: true, trustJar: true, holdMs: 50, readyTimeoutMs: 5000 } });
  return { dir, db, instance, locks, lock, mid, service, run, candidateDir, artifactSha, artifactSize, runtimeId: 'rt21' };
}
async function fixture(options) {
  const s = await prepareTrial(options);
  const trial = await s.run();
  const observedEvidence = s.service.getTrialEvidenceObserver().readSameProcessEvidence({ migrationId: s.mid });
  return { ...s, trial, observedEvidence, generation: observedEvidence.generation };
}
function cleanup(s) { try { s.db.close(); } catch { /* ignore */ } fs.rmSync(s.dir, { recursive: true, force: true }); }
const expectedOf = (s) => ({ db: s.db, locks: s.locks, lockToken: s.lock.ownerToken, migrationId: s.mid, instanceId: s.instance.id, operationId: 'op-trial-1', artifactSha256: s.artifactSha, artifactSize: s.artifactSize, runtimeId: s.runtimeId });
function blockRotation(s) { s.db.prepare('UPDATE instance_migration_txn SET phase=? WHERE migration_id=?').run('candidate_ready', s.mid); }

test('managed trial waits for one clean slow save past the old 3s termination boundary', async t => {
  const s = await prepareTrial({ withGeneration: true, script: [
    "trap 'echo interrupted > signal; exit 143' TERM", ready, 'read cmd', '[ "$cmd" = stop ] || exit 2',
    'sleep 3.4', 'echo complete > saved', 'exit 0',
  ].join('\n') });
  t.after(() => cleanup(s));
  const result = await s.run();
  assert.equal(fs.existsSync(path.join(s.candidateDir, 'signal')), false);
  assert.equal(fs.readFileSync(path.join(s.candidateDir, 'saved'), 'utf8'), 'complete\n');
  assert.equal(result.migration.trialState, 'passed');
  const evidence = s.service.resolveTrialEvidence(result.evidenceId);
  assert.equal(evidence.readiness.kind, 'mc-ready');
  assert.match(evidence.generation.contentDigest, /^[0-9a-f]{64}$/);
});

test('a manual trial also waits for a slow Minecraft save without issuing managed evidence', async t => {
  const s = await prepareTrial({ script: [
    "trap 'echo interrupted > signal; exit 143' TERM", ready, 'read cmd', '[ "$cmd" = stop ] || exit 2',
    'sleep 3.4', 'echo complete > saved', 'exit 0',
  ].join('\n') });
  t.after(() => cleanup(s));
  const result = await s.service.trial(s.instance.id, s.mid, {
    eulaAccepted: true, trustJar: true, holdMs: 50, readyTimeoutMs: 5000,
  });
  assert.equal(result.trialState, 'passed');
  assert.equal(result.trialQuality, 'mc-ready');
  assert.equal(result.trialPid, null);
  assert.equal(fs.existsSync(path.join(s.candidateDir, 'signal')), false);
  assert.equal(fs.readFileSync(path.join(s.candidateDir, 'saved'), 'utf8'), 'complete\n');
  assert.equal(s.service.readSameProcessEvidence({ migrationId: s.mid }), null);
});

async function expectFailure(s, reason) {
  let details;
  await assert.rejects(s.run, error => {
    details = error.details;
    assert.equal(details.code, 'TRIAL_EVIDENCE_NOT_CAPTURED');
    assert.equal(details.reason, reason);
    assert.ok(error.message.includes(reason)); // also visible in assert.rejects diagnostics
    assert.deepEqual(Object.keys(details).sort(), ['code', 'exitCode', 'readyMs', 'reason', 'signal', 'stopMs']);
    assert.ok(Number.isSafeInteger(details.stopMs) && details.stopMs >= 0);
    return true;
  });
  const row = s.service.get(s.mid);
  assert.equal(row.trialState, 'failed');
  assert.equal(row.trialQuality, null);
  assert.equal(row.trialPid, null);
  assert.equal(JSON.parse(row.trialEvidence.split('\n')[0]).reason, reason);
  assert.equal(s.service.readSameProcessEvidence({ migrationId: s.mid }), null);
  return details;
}

test('an escalated stop cannot mint evidence even when a signal handler exits zero', async t => {
  const s = await prepareTrial({ withGeneration: true, script: [
    "trap 'exit 0' TERM", ready, 'read cmd', 'while true; do sleep 0.05; done',
  ].join('\n') });
  t.after(() => cleanup(s));
  // Expire just the graceful deadline early, keeping real pipes and signals.
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) =>
    schedule(fn, ms === stopTimeout() ? 200 : ms, ...args));
  const details = await expectFailure(s, 'forced-stop');
  assert.equal(details.exitCode, 0);
  assert.equal(details.signal, null);
});

for (const [reason, script] of [
  ['exit-before-ready', 'exit 0'],
  ['not-mc-ready', 'echo READY\nread cmd\nexit 0'],
  ['nonzero-exit', ready + '\nread cmd\nexit 143'],
  ['signal-exit', ready + '\nread cmd\nkill -TERM $$'],
  ['generation-baseline-failed', ready + '\nread cmd\nln -s server private-marker\nexit 0'],
]) {
  test('managed trial never reports a pass after ' + reason, async t => {
    const s = await prepareTrial({ withGeneration: true, script });
    t.after(() => cleanup(s));
    await expectFailure(s, reason);
  });
}

test('a TCP listener still present after clean exit blocks evidence under the port lease', async t => {
  const s = await prepareTrial({ withGeneration: true, script: [
    ready, 'read cmd', 'touch stopping', 'while [ ! -f finish ]; do sleep 0.05; done', 'exit 0',
  ].join('\n') });
  t.after(() => cleanup(s));
  const listener = createServer();
  const pending = expectFailure(s, 'port-not-released');
  try {
    await t.waitFor(() => assert.ok(fs.existsSync(path.join(s.candidateDir, 'stopping'))));
    listener.listen({ host: '127.0.0.1', port: s.service.get(s.mid).trialPort, exclusive: true });
    await once(listener, 'listening');
  } finally {
    fs.writeFileSync(path.join(s.candidateDir, 'finish'), '');
    try { await pending; } finally { listener.close(); }
  }
});

test('recordObservedMigrationTrial uses fixed broker/private evidence + recorder, then assert re-reads SQL and lease', async () => {
  const s = await fixture();
  try {
    const proof = await recordObservedMigrationTrial({ migrationService: s.service, db: s.db, locks: s.locks, lockToken: s.lock.ownerToken, migrationId: s.mid, evidenceId: s.trial.evidenceId });
    assert.ok(proof && typeof proof === 'object');
    assert.equal('lockToken' in proof, false);
    const out = assertObservedMigrationTrialReceipt(proof, expectedOf(s));
    assert.equal(out.status, 'observed_migration_trial_receipt_verified'); assert.equal(out.verified, true);
    assert.equal(out.attestationId, s.trial.evidenceId); assert.equal(out.runtimeId, s.runtimeId);
    assert.equal(out.artifactSha256, s.artifactSha); assert.equal(out.artifactSize, s.artifactSize);
    assert.equal(out.authorization, false); assert.equal(out.noWrites, true);
    assert.equal(s.db.prepare('SELECT count(*) c FROM instance_migration_trial_attestation').get().c, 1);
    assert.equal(s.db.prepare('SELECT phase FROM instance_migration_txn WHERE migration_id=?').get(s.mid).phase, 'trial_attested');
    // Every assert re-reads R103; same proof still works.
    assert.equal(assertObservedMigrationTrialReceipt(proof, expectedOf(s)).verified, true);
    s.db.prepare('UPDATE instance_migration_trial_attestation SET evidence_sha256=? WHERE id=?').run('a'.repeat(64),out.attestationId);
    assert.throws(()=>assertObservedMigrationTrialReceipt(proof,expectedOf(s)),e=>e.code==='TRIAL_RECORD_BRIDGE_REREAD_MISMATCH');
  } finally { cleanup(s); }
});

test('wrong evidence/expected/lease/forged proof rejected', async () => {
  const s = await fixture();
  try {
    const proof = await recordObservedMigrationTrial({ migrationService: s.service, db: s.db, locks: s.locks, lockToken: s.lock.ownerToken, migrationId: s.mid, evidenceId: s.trial.evidenceId });
    assert.throws(() => assertObservedMigrationTrialReceipt({}, expectedOf(s)), (e) => e.code === 'TRIAL_RECORD_BRIDGE_PROOF_INVALID');
    assert.throws(() => assertObservedMigrationTrialReceipt(proof, { ...expectedOf(s), artifactSha256: 'b'.repeat(64) }), (e) => e.code === 'TRIAL_RECORD_BRIDGE_ARTIFACT_MISMATCH');
    assert.throws(() => assertObservedMigrationTrialReceipt(proof, { ...expectedOf(s), artifactSize: s.artifactSize + 1 }), (e) => e.code === 'TRIAL_RECORD_BRIDGE_ARTIFACT_SIZE_MISMATCH');
    assert.throws(() => assertObservedMigrationTrialReceipt(proof, { ...expectedOf(s), runtimeId: 'rt-other' }), (e) => e.code === 'TRIAL_RECORD_BRIDGE_RUNTIME_MISMATCH');
    assert.throws(() => assertObservedMigrationTrialReceipt(proof, { ...expectedOf(s), instanceId: '01a00000-0000-7000-8000-00000000ffff' }), (e) => e.code === 'TRIAL_RECORD_BRIDGE_EXPECTED_MISMATCH');
    assert.throws(() => assertObservedMigrationTrialReceipt(proof, { ...expectedOf(s), locks: {} }), (e) => e.code === 'TRIAL_RECORD_BRIDGE_LEASE_REFERENCE_MISMATCH');
    await s.lock.release();
    assert.throws(() => assertObservedMigrationTrialReceipt(proof, expectedOf(s)), (e) => e.code === 'TRIAL_RECORD_BRIDGE_LOCK_LOST');
  } finally { cleanup(s); }
});

test('record rejects evidence mismatch and public lower helper spoof', async () => {
  const s = await fixture();
  try {
    await assert.rejects(() => recordObservedMigrationTrial({ migrationService: s.service, db: s.db, locks: s.locks, lockToken: s.lock.ownerToken, migrationId: s.mid, evidenceId: 'not-the-captured-id' }), (e) => e.code === 'TRIAL_RECORD_BRIDGE_EVIDENCE_MISMATCH');
    // recorder already attested; a lower public resolve helper cannot mint a new proof.
    assert.throws(() => assertObservedMigrationTrialReceipt(Object.freeze({}), expectedOf(s)), (e) => e.code === 'TRIAL_RECORD_BRIDGE_PROOF_INVALID');
  } finally { cleanup(s); }
});


test('optional producer generation is carried exactly and assert-compatible', async () => {
  const s = await fixture({ withGeneration: true });
  try {
    assert.ok(s.generation && s.generation.nonce === '01a00000-0000-7000-8000-000000000077');
    assert.match(s.generation.contentDigest, /^[0-9a-f]{64}$/); assert.match(s.generation.identityDigest, /^[0-9a-f]{64}$/);
    const proof = await recordObservedMigrationTrial({ migrationService: s.service, db: s.db, locks: s.locks, lockToken: s.lock.ownerToken, migrationId: s.mid, evidenceId: s.trial.evidenceId });
    const base = expectedOf(s);
    const withGen = assertObservedMigrationTrialReceipt(proof, { ...base, generation: s.generation });
    assert.deepEqual(withGen.generation, s.generation); assert.match(withGen.generationSha256, /^[0-9a-f]{64}$/);
    // Omitted generation is still backwards-compatible and exposes producer generation.
    assert.deepEqual(assertObservedMigrationTrialReceipt(proof, base).generation, s.generation);
    assert.throws(() => assertObservedMigrationTrialReceipt(proof, { ...base, generation: { ...s.generation, contentDigest: 'f'.repeat(64) } }), (e) => e.code === 'TRIAL_RECORD_BRIDGE_GENERATION_MISMATCH');
    // A proof without producer generation must reject a caller-expected generation.
    const plain = await fixture();
    try {
      const p2 = await recordObservedMigrationTrial({ migrationService: plain.service, db: plain.db, locks: plain.locks, lockToken: plain.lock.ownerToken, migrationId: plain.mid, evidenceId: plain.trial.evidenceId });
      assert.equal(assertObservedMigrationTrialReceipt(p2, expectedOf(plain)).generation, null);
      assert.throws(() => assertObservedMigrationTrialReceipt(p2, { ...expectedOf(plain), generation: s.generation }), (e) => e.code === 'TRIAL_RECORD_BRIDGE_GENERATION_MISSING');
    } finally { cleanup(plain); }
  } finally { cleanup(s); }
});
